import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { evaluateGrading } from "../core/fail-closed-verifier.ts";
import {
  evaluateRevisionTrust,
  renderSanitizedBodyWithVerifiedWitness,
  sanitizeLegacyWitnessLinesOnly,
  type RevisionTrustEvaluation,
} from "../core/proof-tiers.ts";
import {
  isPendingOrUnmeasuredVariantOutcome,
  isRefutedVariantOutcome,
} from "../extraction/legacy-rate-extractor.ts";
import type { HostRenderedEntryMeta } from "../host/codex/codex-adapter.ts";
import { ReaderCalibrationTracker } from "../policies/retrieval-and-fading.ts";
import { openSqliteDatabase, type SqliteDatabaseLike } from "../store/sqlite-compat.ts";
import type { SqliteScientistRepository } from "../store/sqlite-repository.ts";
import { syncCanonicalSha256, type WorkspaceCoordinates } from "../store/types.ts";
import {
  resolveLearningDir,
  workspaceProjectNamespace as locateWorkspaceProjectNamespace,
} from "./storage-locator.ts";
import type { PersistedM2SidecarState } from "./types.ts";

export function workspaceProjectNamespace(workspaceDir: string): string {
  return locateWorkspaceProjectNamespace(workspaceDir);
}

export function learningDir(workspaceDir: string): string {
  return resolveLearningDir(workspaceDir);
}

export function m2SidecarPath(workspaceDir: string): string {
  return join(learningDir(workspaceDir), "m2-state.json");
}

export function m2SidecarLockPath(workspaceDir: string): string {
  return join(learningDir(workspaceDir), "m2-state.lock");
}

export function managementPath(workspaceDir: string): string {
  return join(learningDir(workspaceDir), "management.json");
}

export function teamPath(workspaceDir: string): string {
  return join(learningDir(workspaceDir), "team.json");
}

export class SidecarLockTimeoutError extends Error {
  readonly code = "sidecar_lock_timeout" as const;
  constructor(lockPath: string, timeoutMs: number) {
    super(`Failed to acquire sidecar lock ${lockPath} within ${timeoutMs}ms`);
    this.name = "SidecarLockTimeoutError";
  }
}

export interface SidecarLockOptions {
  readonly timeoutMs?: number;
  readonly staleLockMs?: number;
  readonly holdLockDelayMs?: number;
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as { readonly code?: string } | null)?.code;
    return code === "EPERM";
  }
}

function isLockDbBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { readonly code?: unknown }).code;
  const errno = (error as { readonly errno?: unknown }).errno;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || errno === 5 || errno === 6) {
    return true;
  }
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    msg.includes("sqlite_busy") ||
    msg.includes("sqlite_locked") ||
    msg.includes("database is locked") ||
    msg.includes("database table is locked")
  );
}

function acquireKernelMutex(
  lockDb: SqliteDatabaseLike,
  lockPath: string,
  timeoutMs: number,
  deadline: number,
): void {
  let backoffMs = 5;
  while (true) {
    try {
      lockDb.exec("BEGIN EXCLUSIVE;");
      const hasTable =
        lockDb
          .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lock_meta'")
          .get() !== null;
      if (!hasTable) {
        lockDb.exec("CREATE TABLE IF NOT EXISTS lock_meta (id INTEGER PRIMARY KEY);");
        lockDb.exec("COMMIT;");
        lockDb.exec("BEGIN EXCLUSIVE;");
      }
      return;
    } catch (err: unknown) {
      try {
        if (lockDb.inTransaction) lockDb.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure on busy error
      }
      if (!isLockDbBusyError(err)) {
        throw err;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new SidecarLockTimeoutError(lockPath, timeoutMs);
      }
      sleepSyncMs(Math.min(backoffMs, remaining));
      backoffMs = Math.min(backoffMs * 2, 50);
    }
  }
}

function releaseKernelMutex(lockDb: SqliteDatabaseLike): void {
  try {
    if (lockDb.inTransaction) {
      lockDb.exec("ROLLBACK;");
    }
  } catch {
    // Already rolled back
  }
}

function writeExclusiveLockFile(lockPath: string, lockPayload: string): void {
  const fd = openSync(lockPath, "wx", 0o600);
  try {
    writeFileSync(fd, lockPayload, { encoding: "utf8" });
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function emptySidecarState(): PersistedM2SidecarState {
  return {
    schemaVersion: 2,
    stateRevision: 0,
    calibrationProbes: [],
    bookChapters: [],
    openBlockers: [],
    alertedPairs: [],
    executionReceipts: [],
    entryVerdicts: {},
    trustedDecisions: {},
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeLoadedSidecar(raw: unknown): PersistedM2SidecarState {
  if (!isPlainObject(raw)) {
    return emptySidecarState();
  }
  const obj = raw;
  const sv = obj["schemaVersion"];
  if (sv !== 1 && sv !== 2) {
    return emptySidecarState();
  }
  return {
    schemaVersion: sv,
    stateRevision:
      typeof obj["stateRevision"] === "number" && Number.isInteger(obj["stateRevision"])
        ? obj["stateRevision"]
        : 0,
    calibrationProbes: Array.isArray(obj["calibrationProbes"])
      ? (obj["calibrationProbes"] as PersistedM2SidecarState["calibrationProbes"])
      : [],
    bookChapters: Array.isArray(obj["bookChapters"])
      ? (obj["bookChapters"] as PersistedM2SidecarState["bookChapters"])
      : [],
    openBlockers: Array.isArray(obj["openBlockers"])
      ? (obj["openBlockers"] as PersistedM2SidecarState["openBlockers"])
      : [],
    alertedPairs: Array.isArray(obj["alertedPairs"])
      ? (obj["alertedPairs"] as PersistedM2SidecarState["alertedPairs"])
      : [],
    executionReceipts: Array.isArray(obj["executionReceipts"])
      ? (obj["executionReceipts"] as PersistedM2SidecarState["executionReceipts"])
      : [],
    entryVerdicts: isPlainObject(obj["entryVerdicts"])
      ? (obj["entryVerdicts"] as PersistedM2SidecarState["entryVerdicts"])
      : {},
    trustedDecisions: isPlainObject(obj["trustedDecisions"])
      ? (obj["trustedDecisions"] as PersistedM2SidecarState["trustedDecisions"])
      : {},
    ...(isPlainObject(obj["checkpoints"])
      ? { checkpoints: obj["checkpoints"] as PersistedM2SidecarState["checkpoints"] }
      : {}),
    ...(isPlainObject(obj["decisionLedger"])
      ? { decisionLedger: obj["decisionLedger"] as PersistedM2SidecarState["decisionLedger"] }
      : {}),
    ...(isPlainObject(obj["experienceTrials"])
      ? { experienceTrials: obj["experienceTrials"] as PersistedM2SidecarState["experienceTrials"] }
      : {}),
    ...(isPlainObject(obj["consumedReceipts"])
      ? { consumedReceipts: obj["consumedReceipts"] as PersistedM2SidecarState["consumedReceipts"] }
      : {}),
    ...(isPlainObject(obj["phase1cEvents"])
      ? { phase1cEvents: obj["phase1cEvents"] as PersistedM2SidecarState["phase1cEvents"] }
      : {}),
    ...(isPlainObject(obj["crossScriptReviews"])
      ? { crossScriptReviews: obj["crossScriptReviews"] as PersistedM2SidecarState["crossScriptReviews"] }
      : {}),
    ...(isPlainObject(obj["crossScriptClearances"])
      ? {
          crossScriptClearances: obj[
            "crossScriptClearances"
          ] as PersistedM2SidecarState["crossScriptClearances"],
        }
      : {}),
    ...(isPlainObject(obj["containerReceipts"])
      ? {
          containerReceipts: obj[
            "containerReceipts"
          ] as PersistedM2SidecarState["containerReceipts"],
        }
      : {}),
  };
}

export function loadM2Sidecar(workspaceDir: string): PersistedM2SidecarState {
  const path = m2SidecarPath(workspaceDir);
  if (!existsSync(path)) {
    return emptySidecarState();
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return normalizeLoadedSidecar(parsed);
  } catch {
    // Fail-closed on corrupted sidecar JSON: never crashes reader; verification records resolve as absent.
    return emptySidecarState();
  }
}

function writeSidecarFileAtomicFsync(path: string, state: PersistedM2SidecarState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  const serialized = JSON.stringify(state, null, 2);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, serialized, { encoding: "utf8" });
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/**
 * Cross-process locked read-modify-write coordinator for `m2-state.json`.
 * Every sidecar writer MUST go through this function (no unlocked save helper exists).
 * Uses an OS-kernel-enforced SQLite `BEGIN EXCLUSIVE` mutex (`.learning-scientist/m2-state.lock.sqlite`,
 * auto-released by the OS kernel on crash/SIGKILL) to serialize BOTH critical sections AND dead-lock
 * reclamation of `.learning-scientist/m2-state.lock`, eliminating multi-waiter TOCTOU unlink races.
 * NEVER reclaims a `.learning-scientist/m2-state.lock` owned by a live PID regardless of age.
 * Throws `SidecarLockTimeoutError` on timeout without clobbering disk state.
 */
export function mutateM2SidecarLocked<T>(
  workspaceDir: string,
  mutator: (
    current: PersistedM2SidecarState,
  ) => { readonly nextState: PersistedM2SidecarState | null; readonly result: T },
  options?: SidecarLockOptions,
): T {
  const path = m2SidecarPath(workspaceDir);
  const lockPath = m2SidecarLockPath(workspaceDir);
  const lockDbPath = `${lockPath}.sqlite`;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });

  const timeoutMs = options?.timeoutMs ?? 5_000;
  const staleLockMs = options?.staleLockMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const nonce = randomUUID();
  const lockPayload = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), nonce });

  const lockDb = openSqliteDatabase(lockDbPath, { create: true });
  try {
    lockDb.exec("PRAGMA busy_timeout = 0;");
    try {
      chmodSync(lockDbPath, 0o600);
    } catch {
      // Non-POSIX filesystems may ignore chmod.
    }

    let acquired = false;
    let backoffMs = 5;

    while (!acquired) {
      // Step 1: Acquire OS-kernel exclusive lock so AT MOST ONE waiter can inspect,
      // reclaim a dead lock, create `m2-state.lock`, or mutate `m2-state.json`.
      acquireKernelMutex(lockDb, lockPath, timeoutMs, deadline);
      try {
        writeExclusiveLockFile(lockPath, lockPayload);
        acquired = true;
      } catch (err: unknown) {
        const code = (err as { readonly code?: string } | null)?.code;
        if (code !== "EEXIST") {
          releaseKernelMutex(lockDb);
          throw err;
        }
        // Inspect existing lock file INSIDE the OS-kernel exclusive lock.
        // Every legitimate writer holds the kernel mutex from before creating `m2-state.lock`
        // until after unlinking it, so an empty, half-written, unparseable, or non-object
        // lock file observed here can only come from a creator that died before finishing
        // its write and is reclaimed immediately.
        // NEVER steal a lock held by a live PID regardless of age!
        let shouldReclaim = false;
        let rawLock: string | null = null;
        let readFailed = false;
        try {
          rawLock = readFileSync(lockPath, "utf8");
        } catch {
          readFailed = true;
        }

        if (readFailed) {
          // Lock disappeared concurrently; retry acquire immediately under kernel mutex.
          try {
            writeExclusiveLockFile(lockPath, lockPayload);
            acquired = true;
          } catch {
            // Fall through to release kernel mutex and retry.
          }
        } else if (rawLock !== null) {
          let parsed: unknown;
          let parseFailed = false;
          if (rawLock.trim().length === 0) {
            parseFailed = true;
          } else {
            try {
              parsed = JSON.parse(rawLock);
            } catch {
              parseFailed = true;
            }
          }

          if (parseFailed || typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            shouldReclaim = true;
          } else {
            const parsedObj = parsed as { readonly pid?: unknown };
            if (
              typeof parsedObj.pid === "number" &&
              Number.isInteger(parsedObj.pid) &&
              parsedObj.pid > 0
            ) {
              shouldReclaim = !isProcessAlive(parsedObj.pid);
            } else {
              try {
                const mtimeAgeMs = Date.now() - statSync(lockPath).mtimeMs;
                shouldReclaim = mtimeAgeMs > staleLockMs;
              } catch {
                // Lock disappeared concurrently; retry acquire immediately under kernel mutex.
                try {
                  writeExclusiveLockFile(lockPath, lockPayload);
                  acquired = true;
                } catch {
                  // Fall through to release kernel mutex and retry.
                }
              }
            }
          }
        }

        if (!acquired && shouldReclaim && rawLock !== null) {
          // Atomic reclamation under OS-kernel mutex: unlink dead/incomplete lock and immediately
          // create our own lock file BEFORE releasing the kernel mutex!
          try {
            if (readFileSync(lockPath, "utf8") === rawLock) {
              unlinkSync(lockPath);
              writeExclusiveLockFile(lockPath, lockPayload);
              acquired = true;
            }
          } catch {
            // An external process changed lockPath; release kernel mutex and retry.
          }
        }

        if (!acquired) {
          releaseKernelMutex(lockDb);
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new SidecarLockTimeoutError(lockPath, timeoutMs);
          }
          sleepSyncMs(Math.min(backoffMs, remaining));
          backoffMs = Math.min(backoffMs * 2, 50);
        }
      }
    }

    try {
      const current = loadM2Sidecar(workspaceDir);
      if (options?.holdLockDelayMs && options.holdLockDelayMs > 0) {
        sleepSyncMs(options.holdLockDelayMs);
      }
      const { nextState, result } = mutator(current);
      if (nextState !== null) {
        const persisted: PersistedM2SidecarState = {
          ...nextState,
          schemaVersion: 2,
          stateRevision: (current.stateRevision ?? 0) + 1,
        };
        writeSidecarFileAtomicFsync(path, persisted);
      }
      return result;
    } finally {
      try {
        const currentLock = readFileSync(lockPath, "utf8");
        if (currentLock === lockPayload) {
          unlinkSync(lockPath);
        }
      } catch {
        // Lock already cleaned up
      }
      releaseKernelMutex(lockDb);
    }
  } finally {
    lockDb.close();
  }
}

/**
 * Evaluates effective Phase 1b trust for a single revision against persisted sidecar & active grants.
 */
export function evaluateWorkspaceRevisionTrust(input: {
  readonly revisionId: string;
  readonly coords: WorkspaceCoordinates;
  readonly sidecar: PersistedM2SidecarState;
  readonly repo: SqliteScientistRepository;
  readonly nowMs: number;
}): RevisionTrustEvaluation | null {
  const rev = input.repo.getRevision(input.revisionId);
  if (!rev) return null;
  const edges = input.repo.getEvidenceForRevision(input.revisionId);
  return evaluateRevisionTrust({
    revision: rev,
    coords: input.coords,
    executionReceipts: input.sidecar.executionReceipts ?? [],
    entryVerdicts: input.sidecar.entryVerdicts ?? {},
    trustedDecisions: input.sidecar.trustedDecisions ?? {},
    evidenceEdges: edges,
    isGrantActive: (grantId, grantGeneration) =>
      input.repo.isSourceGrantActive(grantId, grantGeneration, input.nowMs, {
        projectNamespace: input.coords.projectNamespace,
      }),
  });
}

/**
 * Applies Phase 1b R7 delivery witness sanitization and trust demotion across rendered packet entries.
 * - Always strips/downgrades body-embedded `Witnessed check...:` lines (legacy or forged);
 * - Synthesizes verified `Witnessed check (receipt=...):` ONLY when `proofTier === "execution_witnessed"`;
 * - Demotes corrupted/unverified Phase 1b records to `status=conditional | validity=proposed | proof=unverified`;
 * - Preserves byte-for-byte header formatting for true legacy entries except sanitizing legacy witness body lines.
 */
export function applyPhase1bTrustAndSanitizationToEntries(
  entries: readonly StructuredPacketEntry[],
  trustByRevId: ReadonlyMap<string, RevisionTrustEvaluation>,
  alreadyKernelTrustedRevIds?: ReadonlySet<string>,
): StructuredPacketEntry[] {
  return entries.map((entry) => {
    if (entry.meta.kind !== "note") return entry;
    const trust = trustByRevId.get(entry.meta.revisionId);
    const nlIdx = entry.text.indexOf("\n");
    const firstLine = nlIdx >= 0 ? entry.text.slice(0, nlIdx) : entry.text;
    const body = nlIdx >= 0 ? entry.text.slice(nlIdx + 1) : "";

    if (!trust) {
      // If kernel.compile + renderCompiledNoteSegmentForHost already applied Phase 1b trust &
      // witness synthesis for this revision, preserve it intact instead of stripping verified lines!
      if (alreadyKernelTrustedRevIds?.has(entry.meta.revisionId)) {
        return entry;
      }
      const sanitizedBody = sanitizeLegacyWitnessLinesOnly(body);
      if (sanitizedBody === body) return entry;
      return { ...entry, text: nlIdx >= 0 ? `${firstLine}\n${sanitizedBody}` : firstLine };
    }

    let updatedHeader = firstLine;
    if (trust.demoted && !trust.isLegacyRecord) {
      updatedHeader = updatedHeader
        .replace("validity=supported_in_context", `validity=${trust.effectiveValidity}`)
        .replace("status=current", "status=conditional")
        .replace("status=stale_requires_inspection", "status=conditional");
    }
    if (!trust.isLegacyRecord && updatedHeader.startsWith("[") && updatedHeader.endsWith("]")) {
      if (!updatedHeader.includes(" | proof=")) {
        updatedHeader = `${updatedHeader.slice(0, -1)} | proof=${trust.proofTier}]`;
      }
    }

    const sanitizedBody =
      nlIdx >= 0
        ? renderSanitizedBodyWithVerifiedWitness(body, trust)
        : "";
    const nextText = nlIdx >= 0 ? `${updatedHeader}\n${sanitizedBody}` : updatedHeader;
    if (nextText === entry.text) return entry;
    return { ...entry, text: nextText };
  });
}

export interface PersistedChapterQualificationResult {
  readonly disqualifiedEventIds: ReadonlySet<string>;
  readonly downgradedChapterValidityByRevId: ReadonlyMap<string, "proposed" | "disputed">;
}

/**
 * Extracts the COMPLETE (single-line or multiline) `Outcome:` section from a persisted chapter
 * revision's `effectiveContent.detail`, up to the trailing `\nBook: ... -> ...` line or EOF.
 */
function extractChapterOutcomeFromDetail(detail: string): string | null {
  const m = /(?:^|\n)Outcome:\s*([\s\S]*?)(?=\nBook:\s[^\n]*->[^\n]*$|$)/.exec(detail);
  if (!m) return null;
  const trimmed = m[1]!.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Re-validates persisted chapter revisions (including legacy r6/r7 workspaces) against their stored
 * traceable full `Outcome:` text in `notebook.sqlite` so an explicitly pending or numerically
 * mismatched legacy chapter (even across multiple lines!) neither counts toward reader mastery nor
 * renders as `validity=supported_in_context`.
 *
 * Uses metadata-only `listActiveRevisionIdsByClaimPrefix("chapter:")` so unrelated non-chapter
 * notes are NEVER loaded via `repo.getRevision()`!
 */
export function inspectPersistedChapterQualifications(
  sidecar: PersistedM2SidecarState,
  repo: SqliteScientistRepository,
  restrictToRevisionIds?: readonly string[],
): PersistedChapterQualificationResult {
  const disqualifiedEventIds = new Set<string>();
  const downgradedChapterValidityByRevId = new Map<string, "proposed" | "disputed">();
  const candidateChapterIds = new Set<string>();
  if (restrictToRevisionIds !== undefined) {
    for (const revId of restrictToRevisionIds) {
      candidateChapterIds.add(revId);
    }
  } else {
    for (const ch of sidecar.bookChapters) {
      candidateChapterIds.add(ch.revisionId);
    }
    for (const revId of repo.listActiveRevisionIdsByClaimPrefix("chapter:")) {
      candidateChapterIds.add(revId);
    }
  }
  if (candidateChapterIds.size === 0) {
    return { disqualifiedEventIds, downgradedChapterValidityByRevId };
  }
  const sidecarChapterByRevId = new Map(
    sidecar.bookChapters.map((ch) => [ch.revisionId, ch]),
  );
  for (const revId of candidateChapterIds) {
    const rev = repo.getRevision(revId);
    if (!rev || !rev.claimKey.startsWith("chapter:")) continue;
    const sidecarChapter = sidecarChapterByRevId.get(revId);
    const hasVerifiedVerdict = sidecarChapter?.verdict?.status === "verified";
    const outcomeText = extractChapterOutcomeFromDetail(rev.effectiveContent.detail);
    const refuted = outcomeText !== null && isRefutedVariantOutcome(outcomeText);
    const pending =
      !refuted && outcomeText !== null && isPendingOrUnmeasuredVariantOutcome(outcomeText);
    if (!refuted && !pending && hasVerifiedVerdict) continue;

    if (rev.validity === "supported_in_context") {
      downgradedChapterValidityByRevId.set(revId, refuted ? "disputed" : "proposed");
    }
    const srcRef = rev.provenance.sourceRef;
    if (typeof srcRef === "string" && srcRef.startsWith("host-event://")) {
      const evId = srcRef.slice("host-event://".length).trim();
      if (evId.length > 0) disqualifiedEventIds.add(evId);
    }
    for (const edge of repo.getEvidenceForRevision(revId)) {
      if (edge.observationId && edge.observationId.trim().length > 0) {
        disqualifiedEventIds.add(edge.observationId.trim());
      }
    }
  }
  return { disqualifiedEventIds, downgradedChapterValidityByRevId };
}

export interface StructuredPacketEntry {
  readonly text: string;
  readonly meta: HostRenderedEntryMeta;
}

export function applyLegacyChapterQualificationsToEntries(
  entries: readonly StructuredPacketEntry[],
  downgradedByRevId: ReadonlyMap<string, "proposed" | "disputed">,
): StructuredPacketEntry[] {
  if (downgradedByRevId.size === 0) return [...entries];
  return entries.map((entry) => {
    if (entry.meta.kind !== "note") return entry;
    const targetValidity = downgradedByRevId.get(entry.meta.revisionId);
    if (!targetValidity) return entry;
    const nlIdx = entry.text.indexOf("\n");
    const firstLine = nlIdx >= 0 ? entry.text.slice(0, nlIdx) : entry.text;
    const rest = nlIdx >= 0 ? entry.text.slice(nlIdx) : "";
    const updatedHeader = firstLine
      .replace(/\bvalidity=supported_in_context\b/, `validity=${targetValidity}`)
      .replace(/\bstatus=current\b/, "status=conditional");
    return { ...entry, text: `${updatedHeader}${rest}` };
  });
}

export function buildTrackerFromSidecar(
  sidecar: PersistedM2SidecarState,
  repoOrQualifications?: SqliteScientistRepository | PersistedChapterQualificationResult,
): ReaderCalibrationTracker {
  // Durable workspace calibration requires verifiable per-probe event IDs AND valid completed
  // outcomes (rechecked against persisted chapter records for legacy workspaces on reopen!).
  const tracker = new ReaderCalibrationTracker({
    minTransfers: 2,
    minBoundaries: 1,
    requireEventId: true,
  });
  const disqualifiedEventIds =
    repoOrQualifications === undefined
      ? new Set<string>()
      : "disqualifiedEventIds" in repoOrQualifications
        ? repoOrQualifications.disqualifiedEventIds
        : inspectPersistedChapterQualifications(sidecar, repoOrQualifications).disqualifiedEventIds;
  const creditedReceiptsByKey = new Map<string, Set<string>>();
  const seenLineagesByKey = new Map<string, Set<string>>();
  const seenEventIdsByKey = new Map<string, Set<string>>();
  const getSet = (map: Map<string, Set<string>>, key: string): Set<string> => {
    let set = map.get(key);
    if (!set) {
      set = new Set<string>();
      map.set(key, set);
    }
    return set;
  };
  for (const p of sidecar.calibrationProbes) {
    if (p.recurrence) {
      tracker.recordVerifiedRecurrence({
        type: "verifiedRecurrence",
        reader: p.reader,
        note: p.note,
      });
    } else {
      const readerNoteKey = `${p.reader}\u0000${p.note}`;
      const usedReceipts = getSet(creditedReceiptsByKey, readerNoteKey);
      const seenLineages = getSet(seenLineagesByKey, readerNoteKey);
      const seenEventIds = getSet(seenEventIdsByKey, readerNoteKey);
      const normLineage = typeof p.lineage === "string" ? p.lineage.trim() : "";
      const normEventId = typeof p.eventId === "string" ? p.eventId.trim() : "";
      const disqualifiedByChapter =
        normEventId.length > 0 && disqualifiedEventIds.has(normEventId);
      const disqualifiedByOutcome =
        typeof p.variantOutcome === "string" &&
        p.variantOutcome.trim().length > 0 &&
        (isPendingOrUnmeasuredVariantOutcome(p.variantOutcome) ||
          isRefutedVariantOutcome(p.variantOutcome));
      const hasVerifiedVerdict = p.verdict?.status === "verified";
      const gradePassed =
        evaluateGrading(p.grading, p.reader, p.firstAttemptPassed ?? undefined) === true;
      const probeReceipts = Array.isArray(p.receiptIds)
        ? p.receiptIds.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
        : [];
      const reusesReceipt =
        probeReceipts.length === 0 || probeReceipts.some((rid) => usedReceipts.has(rid));
      const eligibleCredit =
        !disqualifiedByChapter &&
        !disqualifiedByOutcome &&
        hasVerifiedVerdict &&
        gradePassed &&
        p.assisted === false &&
        !reusesReceipt;
      const effectiveFirstAttempt: boolean | null =
        p.firstAttemptPassed === false ? false : eligibleCredit ? true : null;
      const wouldCountInTracker =
        effectiveFirstAttempt === true &&
        normLineage.length > 0 &&
        normEventId.length > 0 &&
        !seenLineages.has(normLineage) &&
        !seenEventIds.has(normEventId) &&
        (p.role === "transfer" || p.role === "refuse-shortcut" || p.role === "boundary");
      if (wouldCountInTracker) {
        for (const rid of probeReceipts) {
          usedReceipts.add(rid);
        }
      }
      if (normLineage.length > 0) seenLineages.add(normLineage);
      if (normEventId.length > 0) seenEventIds.add(normEventId);
      tracker.recordProbe({
        type: "probe",
        reader: p.reader,
        note: p.note,
        eventId: p.eventId,
        lineage: p.lineage,
        role: p.role,
        assisted: p.assisted,
        firstAttemptPassed: effectiveFirstAttempt,
      });
    }
  }
  return tracker;
}
