import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  computeCoChangeAssociations,
  type CoChangeAssociation,
  type CoChangeTaskReceipt,
} from "../artifacts/attribution.ts";

export { computeCoChangeAssociations, type CoChangeAssociation, type CoChangeTaskReceipt };

export interface ManagedNoteStateEntry {
  readonly id: string;
  readonly value: string;
  readonly erased?: boolean;
}

export type LocalManagementAction =
  | { readonly kind: "pin" }
  | { readonly kind: "unpin" }
  | { readonly kind: "pause" }
  | { readonly kind: "resume" }
  | { readonly kind: "observe"; readonly value: string; readonly newRevision?: string }
  | { readonly kind: "revert"; readonly target: string; readonly newRevision: string }
  | { readonly kind: "erase"; readonly target?: string };

export interface LocalManagementSnapshot {
  readonly history: readonly string[];
  readonly active: { readonly id: string; readonly value: string } | null;
  readonly pinned: boolean;
  readonly paused: boolean;
  readonly ordinaryCaptures: number;
  readonly revisions?: readonly ManagedNoteStateEntry[];
}

export interface PersistedLocalManagementState {
  readonly schemaVersion: 1;
  readonly revisions: readonly ManagedNoteStateEntry[];
  readonly historyIds: readonly string[];
  readonly activeId: string | null;
  readonly pinned: boolean;
  readonly paused: boolean;
  readonly ordinaryCaptures: number;
  readonly coChangeReceipts?: readonly CoChangeTaskReceipt[];
}

/**
 * 4B On-Demand Local Note Management Controller (A05, N03, P03):
 * - Supports inspect, pin/unpin, pause/resume capture, immutable versioned revert, and physical erase;
 * - Guarantees unique immutable revision IDs even after restoring sparse histories (e.g. `["r2"]`),
 *   and explicitly rejects duplicate explicit revision IDs instead of overwriting prior values;
 * - Persists durably across process restarts via atomic JSON sidecar state (strictly outside M1 SQLite schema);
 * - Runs strictly on demand (zero background watchers or idle daemons).
 */
export class LocalNoteManager {
  private readonly revisions = new Map<string, ManagedNoteStateEntry>();
  private readonly historyIds: string[] = [];
  private readonly coChangeReceipts: CoChangeTaskReceipt[] = [];
  private readonly reservedRevisionIds: ReadonlySet<string>;
  private activeId: string | null = null;
  private pinned = false;
  private paused = false;
  private ordinaryCaptures = 0;
  private storagePath: string | null = null;

  constructor(
    initialState: readonly ManagedNoteStateEntry[],
    options?: {
      readonly storagePath?: string;
      readonly coChangeReceipts?: readonly CoChangeTaskReceipt[];
      readonly reservedRevisionIds?: ReadonlySet<string> | readonly string[];
    },
  ) {
    this.storagePath = options?.storagePath ?? null;
    this.reservedRevisionIds = options?.reservedRevisionIds
      ? new Set(options.reservedRevisionIds)
      : new Set();
    for (const entry of initialState) {
      if (this.revisions.has(entry.id)) continue;
      this.revisions.set(entry.id, { ...entry });
      this.historyIds.push(entry.id);
      if (!entry.erased) {
        this.activeId = entry.id;
      }
    }
    if (options?.coChangeReceipts) {
      for (const r of options.coChangeReceipts) {
        this.coChangeReceipts.push(structuredClone(r));
      }
    }
  }

  static openDurable(
    storagePath: string,
    defaultInitialState: readonly ManagedNoteStateEntry[] = [],
    options?: {
      readonly reservedRevisionIds?: ReadonlySet<string> | readonly string[];
    },
  ): LocalNoteManager {
    if (existsSync(storagePath)) {
      const parsed = JSON.parse(readFileSync(storagePath, "utf8")) as PersistedLocalManagementState;
      const mgr = new LocalNoteManager([], {
        storagePath,
        coChangeReceipts: parsed.coChangeReceipts ?? [],
        reservedRevisionIds: options?.reservedRevisionIds,
      });
      for (const entry of parsed.revisions ?? []) {
        mgr.revisions.set(entry.id, { ...entry });
      }
      for (const id of parsed.historyIds ?? []) {
        mgr.historyIds.push(id);
      }
      mgr.activeId = parsed.activeId ?? null;
      mgr.pinned = Boolean(parsed.pinned);
      mgr.paused = Boolean(parsed.paused);
      mgr.ordinaryCaptures = Number(parsed.ordinaryCaptures ?? 0);
      return mgr;
    }
    const mgr = new LocalNoteManager(defaultInitialState, {
      storagePath,
      reservedRevisionIds: options?.reservedRevisionIds,
    });
    mgr.save();
    return mgr;
  }

  private isRevisionIdOccupied(id: string): boolean {
    return this.revisions.has(id) || this.reservedRevisionIds.has(id);
  }

  private allocateUniqueRevisionId(): string {
    let maxNum = this.historyIds.length;
    const scanId = (id: string) => {
      const m = /^r(\d+)$/.exec(id);
      if (m) {
        const n = Number.parseInt(m[1]!, 10);
        if (Number.isSafeInteger(n) && n > maxNum) {
          maxNum = n;
        }
      }
    };
    for (const id of this.revisions.keys()) {
      scanId(id);
    }
    for (const id of this.reservedRevisionIds) {
      scanId(id);
    }
    let next = maxNum + 1;
    while (this.isRevisionIdOccupied(`r${next}`)) {
      next += 1;
    }
    return `r${next}`;
  }

  save(): void {
    if (!this.storagePath) return;
    const state: PersistedLocalManagementState = {
      schemaVersion: 1,
      revisions: [...this.revisions.values()].map((r) => ({ ...r })),
      historyIds: [...this.historyIds],
      activeId: this.activeId,
      pinned: this.pinned,
      paused: this.paused,
      ordinaryCaptures: this.ordinaryCaptures,
      coChangeReceipts: this.coChangeReceipts.map((r) => structuredClone(r)),
    };
    mkdirSync(dirname(this.storagePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.storagePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.storagePath);
  }

  recordCoChangeReceipt(receipt: CoChangeTaskReceipt): void {
    this.coChangeReceipts.push(structuredClone(receipt));
    this.save();
  }

  getCoChangeHints(focusFile: string): readonly CoChangeAssociation[] {
    return computeCoChangeAssociations(focusFile, this.coChangeReceipts);
  }

  inspectRevision(revisionId: string): ManagedNoteStateEntry | null {
    const entry = this.revisions.get(revisionId);
    if (!entry || entry.erased) return null;
    return { ...entry };
  }

  /**
   * Metadata-only identity check covering BOTH active and historically retired/erased IDs in
   * `management.json` so a retired manual ID cannot be silently reallocated by cross-source revert!
   */
  hasRevisionId(revisionId: string): boolean {
    return this.revisions.has(revisionId) || this.historyIds.includes(revisionId);
  }

  apply(action: LocalManagementAction): { readonly ok: boolean; readonly revisionId?: string; readonly reason?: string } {
    switch (action.kind) {
      case "pin":
        if (!this.activeId || this.revisions.get(this.activeId)?.erased) {
          return { ok: false, reason: "no_active_revision" };
        }
        this.pinned = true;
        this.save();
        return { ok: true };

      case "unpin":
        this.pinned = false;
        this.save();
        return { ok: true };

      case "pause":
        this.paused = true;
        this.save();
        return { ok: true };

      case "resume":
        this.paused = false;
        this.save();
        return { ok: true };

      case "observe": {
        if (this.paused) {
          return { ok: true, reason: "capture_paused" };
        }
        if (action.newRevision !== undefined) {
          const trimmed = action.newRevision.trim();
          if (trimmed.length === 0) {
            return { ok: false, reason: "invalid_revision_id" };
          }
          if (this.isRevisionIdOccupied(trimmed)) {
            return { ok: false, reason: "duplicate_revision_id" };
          }
          this.revisions.set(trimmed, { id: trimmed, value: action.value });
          this.historyIds.push(trimmed);
          this.activeId = trimmed;
          this.ordinaryCaptures += 1;
          this.save();
          return { ok: true, revisionId: trimmed };
        }
        const id = this.allocateUniqueRevisionId();
        this.revisions.set(id, { id, value: action.value });
        this.historyIds.push(id);
        this.activeId = id;
        this.ordinaryCaptures += 1;
        this.save();
        return { ok: true, revisionId: id };
      }

      case "revert": {
        const target = this.revisions.get(action.target);
        if (!target || target.erased) {
          return { ok: false, reason: "target_revision_unavailable_or_erased" };
        }
        const nextId = action.newRevision.trim();
        if (nextId.length === 0) {
          return { ok: false, reason: "invalid_revision_id" };
        }
        if (this.isRevisionIdOccupied(nextId)) {
          return { ok: false, reason: "duplicate_revision_id" };
        }
        this.revisions.set(nextId, { id: nextId, value: target.value });
        this.historyIds.push(nextId);
        this.activeId = nextId;
        this.save();
        return { ok: true, revisionId: nextId };
      }

      case "erase": {
        const targetId = action.target ?? this.activeId;
        if (!targetId) return { ok: false, reason: "no_target" };
        const existing = this.revisions.get(targetId);
        if (!existing || existing.erased) return { ok: false, reason: "not_found" };
        this.revisions.set(targetId, { id: targetId, value: "", erased: true });
        if (this.activeId === targetId) {
          this.activeId = null;
          this.pinned = false;
        }
        this.save();
        return { ok: true };
      }
    }
  }

  snapshot(): LocalManagementSnapshot {
    const activeEntry = this.activeId ? this.revisions.get(this.activeId) : null;
    return {
      history: [...this.historyIds],
      active:
        activeEntry && !activeEntry.erased
          ? { id: activeEntry.id, value: activeEntry.value }
          : null,
      pinned: this.pinned,
      paused: this.paused,
      ordinaryCaptures: this.ordinaryCaptures,
    };
  }

  detailedSnapshot(): LocalManagementSnapshot & { readonly revisions: readonly ManagedNoteStateEntry[] } {
    return {
      ...this.snapshot(),
      revisions: this.historyIds
        .map((id) => this.revisions.get(id))
        .filter((e): e is ManagedNoteStateEntry => Boolean(e) && !e!.erased)
        .map((e) => ({ id: e.id, value: e.value })),
    };
  }
}
