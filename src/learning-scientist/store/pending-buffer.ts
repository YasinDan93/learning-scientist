import {
  coordinatesKey,
  type PendingEventRecord,
  type WorkspaceCoordinates,
} from "./types.ts";

export interface PendingBufferOptions {
  /** Hard byte ceiling per scoped stream/epoch buffer. */
  readonly maxBytesPerStream?: number;
  /** Default lifetime (ms) for transient pending events before expiration. */
  readonly defaultTtlMs?: number;
}

export interface TurnUnresolvedMarker {
  readonly turnId: string;
  readonly eventId: string;
  readonly objectionText: string;
  readonly candidateRevisionIds: readonly string[];
  readonly createdAt: number;
}

export type PendingPreflightResult =
  | { readonly ok: true; readonly projectedBytes: number }
  | { readonly ok: true; readonly duplicate: PendingEventRecord }
  | { readonly ok: false; readonly status: "conflict"; readonly reason: "event_id_payload_mismatch" }
  | {
      readonly ok: false;
      readonly status: "backpressure_overflow";
      readonly reason: "pending_buffer_byte_limit";
      readonly currentBytes: number;
      readonly maxBytes: number;
    };

export type PendingPushResult =
  | {
      readonly status: "accepted";
      readonly compacted: boolean;
      readonly byteLength: number;
    }
  | {
      readonly status: "duplicate";
      readonly existing: PendingEventRecord;
    }
  | {
      readonly status: "conflict";
      readonly reason: "event_id_payload_mismatch";
    }
  | {
      readonly status: "backpressure_overflow";
      readonly reason: "pending_buffer_byte_limit";
      readonly currentBytes: number;
      readonly maxBytes: number;
    };

interface PendingBucketEntry {
  readonly event: PendingEventRecord;
  readonly loadedAt: number;
}

interface StreamPendingBucket {
  entries: PendingBucketEntry[];
  parked: boolean;
  parkedAt: number | null;
  unresolvedByTurn: Map<string, TurnUnresolvedMarker[]>;
}

const DEFAULT_MAX_BYTES_PER_STREAM = 64 * 1024;
const DEFAULT_TTL_MS = 30 * 60 * 1000;

function estimateEventBytes(event: PendingEventRecord): number {
  return Buffer.byteLength(JSON.stringify(event), "utf8");
}

/**
 * Strictly RAM-only transient pending buffer partitioned by
 * (projectNamespace, worktreeId, taskStreamId, workspaceEpochId).
 *
 * Guarantees:
 * - Raw pending conversation NEVER touches SQLite, disk caches, or durable logs (C05 / C11).
 * - Preflight `canAccept()` validates capacity with ZERO mutation before durable sequence claiming.
 * - Binding instructions (`replace`, `turn_exception`, `objection`) and user observations are
 *   NEVER silently truncated under byte pressure: if the event does not fit intact, an explicit
 *   `backpressure_overflow` is returned and all existing pending state stays 100% unchanged!
 * - RAM TTL is measured from `loadedAt` so events replayed after a long restart/sleep preserve
 *   their original `observedAt` provenance without being prematurely evicted on reload.
 */
export class PendingBuffer {
  private readonly maxBytesPerStream: number;
  private readonly defaultTtlMs: number;
  private readonly buckets = new Map<string, StreamPendingBucket>();

  constructor(options: PendingBufferOptions = {}) {
    this.maxBytesPerStream = options.maxBytesPerStream ?? DEFAULT_MAX_BYTES_PER_STREAM;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_TTL_MS;
  }

  private getOrCreateBucket(coords: WorkspaceCoordinates): StreamPendingBucket {
    const key = coordinatesKey(coords);
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        entries: [],
        parked: false,
        parkedAt: null,
        unresolvedByTurn: new Map(),
      };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private liveEvents(bucket: StreamPendingBucket, nowMs: number): PendingEventRecord[] {
    return bucket.entries
      .filter((entry) => nowMs - entry.loadedAt <= this.defaultTtlMs)
      .map((entry) => entry.event);
  }

  private eventsBytes(events: readonly PendingEventRecord[]): number {
    let total = 0;
    for (const event of events) {
      total += estimateEventBytes(event);
    }
    return total;
  }

  /**
   * Pure non-mutating preflight check called BEFORE durable SQLite sequence allocation.
   * Ensures a failed capacity check never consumes a durable sequence or alters prior RAM state.
   */
  canAccept(event: PendingEventRecord, nowMs: number): PendingPreflightResult {
    const bucket = this.buckets.get(coordinatesKey(event.coords));
    const currentEvents = bucket ? this.liveEvents(bucket, nowMs) : [];
    const existing = currentEvents.find((item) => item.eventId === event.eventId);
    if (existing) {
      if (existing.payloadDigest === event.payloadDigest) {
        return { ok: true, duplicate: structuredClone(existing) };
      }
      return { ok: false, status: "conflict", reason: "event_id_payload_mismatch" };
    }

    const currentBytes = this.eventsBytes(currentEvents);
    const candidateBytes = estimateEventBytes(event);
    if (currentBytes + candidateBytes > this.maxBytesPerStream) {
      return {
        ok: false,
        status: "backpressure_overflow",
        reason: "pending_buffer_byte_limit",
        currentBytes,
        maxBytes: this.maxBytesPerStream,
      };
    }

    return { ok: true, projectedBytes: currentBytes + candidateBytes };
  }

  push(event: PendingEventRecord, nowMs: number): PendingPushResult {
    const preflight = this.canAccept(event, nowMs);
    if (!preflight.ok) {
      if (preflight.status === "conflict") {
        return { status: "conflict", reason: preflight.reason };
      }
      return {
        status: "backpressure_overflow",
        reason: preflight.reason,
        currentBytes: preflight.currentBytes,
        maxBytes: preflight.maxBytes,
      };
    }
    if ("duplicate" in preflight) {
      return { status: "duplicate", existing: preflight.duplicate };
    }

    const bucket = this.getOrCreateBucket(event.coords);
    this.evictExpiredInternal(bucket, nowMs);
    bucket.entries.push({ event: structuredClone(event), loadedAt: nowMs });
    bucket.entries.sort((a, b) => a.event.sequence - b.event.sequence);
    return {
      status: "accepted",
      compacted: false,
      byteLength: this.eventsBytes(bucket.entries.map((entry) => entry.event)),
    };
  }

  list(coords: WorkspaceCoordinates, nowMs?: number): PendingEventRecord[] {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket) return [];
    if (nowMs !== undefined) {
      this.evictExpiredInternal(bucket, nowMs);
    }
    return structuredClone(bucket.entries.map((entry) => entry.event));
  }

  /** Capture pending events strictly after contiguousCursor for snapshot-consistent reads (C01/C02). */
  snapshotTail(
    coords: WorkspaceCoordinates,
    contiguousCursor: number,
    nowMs?: number,
  ): PendingEventRecord[] {
    return this.list(coords, nowMs).filter((event) => event.sequence > contiguousCursor);
  }

  releaseThrough(coords: WorkspaceCoordinates, contiguousCursor: number): number {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket) return 0;
    const before = bucket.entries.length;
    bucket.entries = bucket.entries.filter((entry) => entry.event.sequence > contiguousCursor);
    return before - bucket.entries.length;
  }

  /**
   * Release specific events from RAM by `eventId` without comparing in-memory sequence numbers.
   * Safe after head-aligned commits whose durable renumbering may have moved other uncommitted
   * in-memory events past `publishedCursor`. Pure in-memory operation (zero storage reads).
   */
  releaseByEventIds(coords: WorkspaceCoordinates, eventIds: Iterable<string>): number {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket || bucket.entries.length === 0) return 0;
    const dropSet = eventIds instanceof Set ? eventIds : new Set(eventIds);
    if (dropSet.size === 0) return 0;
    const before = bucket.entries.length;
    bucket.entries = bucket.entries.filter((entry) => !dropSet.has(entry.event.eventId));
    return before - bucket.entries.length;
  }

  hasEntries(coords: WorkspaceCoordinates): boolean {
    const bucket = this.buckets.get(coordinatesKey(coords));
    return bucket !== undefined && bucket.entries.length > 0;
  }

  /**
   * Reconcile in-memory pending entries with durable `ingested_events` metadata after
   * another writer renumbers or settles uncommitted events (e.g. head-aligned settlement).
   * - Updates `sequence` for entries still `pending` in durable storage;
   * - Drops entries whose durable state is no longer `pending`;
   * - NEVER adds new events or resurrects already-settled events into RAM.
   */
  reconcileSequences(
    coords: WorkspaceCoordinates,
    durablePendingSeqByEventId: ReadonlyMap<string, number>,
    durableNonPendingEventIds?: ReadonlySet<string>,
  ): number {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket || bucket.entries.length === 0) {
      return 0;
    }
    let changed = 0;
    const nextEntries: PendingBucketEntry[] = [];
    for (const entry of bucket.entries) {
      if (durableNonPendingEventIds?.has(entry.event.eventId)) {
        changed += 1;
        continue;
      }
      const durableSeq = durablePendingSeqByEventId.get(entry.event.eventId);
      if (durableSeq !== undefined && durableSeq !== entry.event.sequence) {
        nextEntries.push({
          event: { ...entry.event, sequence: durableSeq },
          loadedAt: entry.loadedAt,
        });
        changed += 1;
      } else {
        nextEntries.push(entry);
      }
    }
    if (changed > 0) {
      nextEntries.sort((a, b) => a.event.sequence - b.event.sequence);
      bucket.entries = nextEntries;
    }
    return changed;
  }

  /** Park a stream on ordinary branch switch without deleting or transferring its events (C10). */
  park(coords: WorkspaceCoordinates, nowMs: number): void {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket) return;
    bucket.parked = true;
    bucket.parkedAt = nowMs;
  }

  /** Restore a parked stream only if its pending events are still within TTL. */
  restore(
    coords: WorkspaceCoordinates,
    nowMs: number,
  ): { readonly restored: boolean; readonly eventCount: number } {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket) return { restored: false, eventCount: 0 };
    this.evictExpiredInternal(bucket, nowMs);
    bucket.parked = false;
    bucket.parkedAt = null;
    return { restored: true, eventCount: bucket.entries.length };
  }

  isParked(coords: WorkspaceCoordinates): boolean {
    return this.buckets.get(coordinatesKey(coords))?.parked ?? false;
  }

  /** Record turn-scoped unresolved objection markers that automatically clear on endTurn (C08). */
  recordTurnUnresolved(coords: WorkspaceCoordinates, marker: TurnUnresolvedMarker): void {
    const bucket = this.getOrCreateBucket(coords);
    const list = bucket.unresolvedByTurn.get(marker.turnId) ?? [];
    if (!list.some((item) => item.eventId === marker.eventId)) {
      list.push(structuredClone(marker));
      bucket.unresolvedByTurn.set(marker.turnId, list);
    }
  }

  getTurnUnresolved(coords: WorkspaceCoordinates, turnId: string): TurnUnresolvedMarker[] {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket) return [];
    return structuredClone(bucket.unresolvedByTurn.get(turnId) ?? []);
  }

  /**
   * Pure non-mutating peek of eventIds that `endTurn(coords, turnId)` would expire.
   * Allows `kernel.endTurn()` to persist `'expired_turn'` on disk FIRST so write-lock
   * failures never leave RAM cleaned while disk remains `'pending'` (P1-R2-3).
   */
  peekTurnExpirableEventIds(coords: WorkspaceCoordinates, turnId: string): readonly string[] {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket) return [];
    const markers = bucket.unresolvedByTurn.get(turnId) ?? [];
    const markerEventIds = new Set(markers.map((m) => m.eventId));
    const result: string[] = [];
    for (const entry of bucket.entries) {
      const event = entry.event;
      const shouldExpire =
        (event.intent === "objection" && markerEventIds.has(event.eventId)) ||
        (event.turnId === turnId &&
          (event.intent === "turn_exception" || event.intent === "objection"));
      if (shouldExpire) {
        result.push(event.eventId);
      }
    }
    return result;
  }

  /**
   * End-of-turn cleanup (C08 / P1-3):
   * - Auto-clears turn-local unresolved objection markers for `turnId`;
   * - Auto-expires `turn_exception` and `objection` pending events scoped to `turnId`;
   * - Returns the exact expired `eventIds` so durable metadata records `'expired_turn'`
   *   instead of falsely reporting a crash gap on the next turn!
   */
  endTurn(
    coords: WorkspaceCoordinates,
    turnId: string,
  ): {
    readonly clearedExceptions: number;
    readonly clearedUnresolvedMarkers: number;
    readonly expiredEventIds: readonly string[];
  } {
    const bucket = this.buckets.get(coordinatesKey(coords));
    if (!bucket) {
      return { clearedExceptions: 0, clearedUnresolvedMarkers: 0, expiredEventIds: [] };
    }
    const markers = bucket.unresolvedByTurn.get(turnId) ?? [];
    const markerEventIds = new Set(markers.map((m) => m.eventId));
    bucket.unresolvedByTurn.delete(turnId);

    const expiredEventIds: string[] = [];
    const retained: PendingBucketEntry[] = [];
    for (const entry of bucket.entries) {
      const event = entry.event;
      const shouldExpire =
        (event.intent === "objection" && markerEventIds.has(event.eventId)) ||
        (event.turnId === turnId &&
          (event.intent === "turn_exception" || event.intent === "objection"));
      if (shouldExpire) {
        expiredEventIds.push(event.eventId);
      } else {
        retained.push(entry);
      }
    }
    bucket.entries = retained;
    return {
      clearedExceptions: expiredEventIds.length,
      clearedUnresolvedMarkers: markers.length,
      expiredEventIds,
    };
  }

  /** Drop all pending events belonging to a revoked grant immediately (A03 / C09). */
  purgeGrant(grantId: string): number {
    let removed = 0;
    for (const bucket of this.buckets.values()) {
      const before = bucket.entries.length;
      bucket.entries = bucket.entries.filter((entry) => entry.event.grantId !== grantId);
      removed += before - bucket.entries.length;
    }
    return removed;
  }

  /** Simulate full process loss (C04): clears all RAM-only state. */
  clearAllForCrashSimulation(): void {
    this.buckets.clear();
  }

  private evictExpiredInternal(bucket: StreamPendingBucket, nowMs: number): void {
    bucket.entries = bucket.entries.filter(
      (entry) => nowMs - entry.loadedAt <= this.defaultTtlMs,
    );
  }
}
