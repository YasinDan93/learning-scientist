// Workspace-level orchestration for r11 N3 raw ledger, consolidation package, verification, and deterministic writes.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  buildConsolidationPackage,
  computeConsolidationPressure,
  CONSOLIDATION_DEFAULT_MAX_RAW_ITEMS,
  CONSOLIDATION_MAX_RECENT_CORRECTIONS,
  DEFAULT_CONSOLIDATION_THRESHOLDS,
  selectFirstRawCluster,
  type ConsolidationPackage,
  type ConsolidationPressure,
  type ConsolidationThresholds,
} from "../consolidation/package.ts";
import {
  canonicalJsonNfc,
  computeRawItemIdentity,
  extractReceiptPointerId,
  initialPointerStatus,
  isNonPathPointer,
  mapMcpRawSource,
  normalizeRawField,
  normalizeRawTags,
  RAW_LEDGER_MAX_OPEN_ITEMS,
  RAW_POINTER_RECHECK_MS,
  stripPointerFragment,
  type McpRawKind,
} from "../consolidation/raw-ledger.ts";
import {
  canonicalizeSubmitResults,
  computeConsolidationRunIdentity,
  verifyConsolidationSubmission,
  type VerifiedResultSummary,
} from "../consolidation/verify.ts";
import {
  planConsolidationWrites,
  type PlannedConsolidationEvent,
} from "../consolidation/write.ts";
import type { ScopedExecutionReceipt } from "../core/proof-tiers.ts";
import {
  hasAnyPendingPlanKey,
  hasPendingConsolidationPlan,
  type FinalizeConsolidationRunResult,
  type UpdateRawPointerInput,
} from "../store/repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  type ConsolidationRunRecord,
  type ConsolidationWritesRecord,
  type EventDisposition,
  type EvidenceEdgeRecord,
  type NoteRevisionRecord,
  type RawItemRecord,
  type RawPointerStatus,
  type RecallLifecycleRecord,
  type RecentCorrectionSummary,
  type WorkspaceCoordinates,
  type WorkspaceObservation,
} from "../store/types.ts";
import { loadM2Sidecar } from "./sidecar.ts";
import {
  openAuthorizedWorkspaceKernelReadOnly,
  openWorkspaceKernel,
  type WorkspaceKernelHandle,
} from "./workspace-store.ts";

export type ConsolidationGateFailure =
  | { readonly status: "no_authorized_notebook" }
  | { readonly status: "principal_mismatch" }
  | { readonly status: "grant_revoked" }
  | { readonly status: "unavailable"; readonly reason: string };

export type AddRawItemWorkspaceResult =
  | ConsolidationGateFailure
  | {
      readonly status: "ok";
      readonly rawId: string;
      readonly deduplicated: boolean;
      readonly pressure: ConsolidationPressure;
      readonly consolidateSuggested: boolean;
    }
  | {
      readonly status: "ledger_full";
      readonly pressure: ConsolidationPressure;
      readonly consolidateSuggested: boolean;
    };

export type PrepareConsolidationWorkspaceResult =
  | ConsolidationGateFailure
  | {
      readonly status: "nothing_to_consolidate";
      readonly pressure: ConsolidationPressure;
      readonly consolidateSuggested: boolean;
    }
  | {
      readonly status: "ok";
      readonly package: ConsolidationPackage;
      readonly pressure: ConsolidationPressure;
      readonly consolidateSuggested: boolean;
    };

export interface WorkspaceAutoWriteConfig {
  readonly enabled: boolean;
  readonly maxPerHour: number;
  readonly maxPerRun: number;
}

const DEFAULT_RAW_RETENTION_DAYS = 30;
const MS_PER_DAY = 86_400_000;
const AUTO_RATE_WINDOW_MS = 60 * 60_000;
const CORRECTION_PAGE_INITIAL = 50;
const CORRECTION_PAGE_MULTIPLIER = 4;
const SUBMISSION_PREFLIGHT_MAX_BYTES = 32 * 1024;
const SUBMISSION_PREFLIGHT_EVENT_OVERHEAD_BYTES = 512;
const VERIFIED_RECEIPT_IDENTITY_PREFIX = "receipt-identity:v1\u0000";
const CALLER_TEXT_IDENTITY_PREFIX = "caller-text:v1\u0000";
const DEFAULT_AUTO_WRITE_CONFIG: WorkspaceAutoWriteConfig = {
  enabled: false,
  maxPerHour: 10,
  maxPerRun: 5,
};

export interface PendingConsolidationPlan {
  readonly coords?: WorkspaceCoordinates;
  readonly commitId: string;
  readonly settlePayloadDigest: string;
  readonly events: readonly PlannedConsolidationEvent[];
  readonly newRevisions: readonly NoteRevisionRecord[];
  readonly newLifecycles: readonly RecallLifecycleRecord[];
  readonly newEvidenceEdges: readonly EvidenceEdgeRecord[];
  readonly nowMs: number;
}

export type SubmitConsolidationWorkspaceResult =
  | ConsolidationGateFailure
  | { readonly status: "package_stale" }
  | { readonly status: "run_reverted" }
  | {
      readonly status: "ok";
      readonly runId: string;
      readonly replayed: boolean;
      readonly results: readonly VerifiedResultSummary[];
      readonly writes: ConsolidationWritesRecord;
    };

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isEqualOrWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

/**
 * Read-only reachability check for a workspace-relative pointer.
 * Uses only lstat/realpath; never reads file contents and rejects paths or symlinks escaping the workspace.
 */
export function checkWorkspaceRelativePointer(
  workspace: string,
  pointer: string,
): RawPointerStatus {
  if (isNonPathPointer(pointer)) {
    return "not_applicable";
  }
  const pathPart = stripPointerFragment(pointer).trim();
  if (pathPart.length === 0 || hasControlChar(pathPart)) {
    return "unreachable";
  }
  if (
    isAbsolute(pathPart) ||
    pathPart.startsWith("/") ||
    pathPart.startsWith("\\") ||
    (pathPart.length >= 2 && pathPart[1] === ":" && isAsciiLetter(pathPart[0]!))
  ) {
    return "unreachable";
  }
  const slashNorm = pathPart.replaceAll("\\", "/");
  const segments = slashNorm.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      return "unreachable";
    }
  }
  try {
    const realWs = realpathSync(resolve(workspace));
    const cleanedSegments = segments.filter((s) => s.length > 0 && s !== ".");
    const candidate = resolve(realWs, ...cleanedSegments);
    if (!isEqualOrWithin(candidate, realWs)) {
      return "unreachable";
    }
    lstatSync(candidate);
    const realTarget = realpathSync(candidate);
    if (!isEqualOrWithin(realTarget, realWs)) {
      return "unreachable";
    }
    return "reachable";
  } catch {
    return "unreachable";
  }
}

function validateHandleGate(
  handle: WorkspaceKernelHandle,
  principal: string,
  nowMs: number,
): ConsolidationGateFailure | null {
  const grantRec = handle.repo.getGrant(handle.grant.grantId);
  if (!grantRec) {
    return { status: "no_authorized_notebook" };
  }
  if (grantRec.principal !== principal) {
    return { status: "principal_mismatch" };
  }
  if (
    grantRec.state !== "active" ||
    grantRec.generation !== handle.grant.generation ||
    !handle.repo.isSourceGrantActive(grantRec.grantId, grantRec.generation, nowMs, {
      projectNamespace: handle.projectNamespace,
    })
  ) {
    return { status: "grant_revoked" };
  }
  return null;
}

interface ExpectedGrantSnapshot {
  readonly grantId: string;
  readonly generation: number;
}

function checkReadOnlyWorkspaceGate(
  workspace: string,
  principal: string,
  nowMs: number,
  observation?: WorkspaceObservation,
  expectedGrant?: ExpectedGrantSnapshot,
): ConsolidationGateFailure | null {
  const opened = openAuthorizedWorkspaceKernelReadOnly(workspace, { observation, nowMs });
  if (opened.status === "blank") {
    return { status: "no_authorized_notebook" };
  }
  if (opened.status === "unavailable") {
    return { status: "unavailable", reason: opened.reason };
  }
  if (opened.status === "revoked") {
    return opened.grantPrincipal !== principal
      ? { status: "principal_mismatch" }
      : { status: "grant_revoked" };
  }
  try {
    const liveFail = validateHandleGate(opened.handle, principal, nowMs);
    if (liveFail !== null) {
      return liveFail;
    }
    if (
      expectedGrant !== undefined &&
      (opened.handle.grant.grantId !== expectedGrant.grantId ||
        opened.handle.grant.generation !== expectedGrant.generation)
    ) {
      return { status: "grant_revoked" };
    }
    return null;
  } finally {
    opened.handle.close();
  }
}

function encodeCodePointsHex(value: string): string {
  const parts: string[] = [];
  for (const ch of value) {
    parts.push(ch.codePointAt(0)!.toString(16));
  }
  return parts.join(".");
}

function estimatePendingPlanPublishBytes(events: readonly PlannedConsolidationEvent[]): number {
  let total = 0;
  for (const ev of events) {
    total +=
      Buffer.byteLength(JSON.stringify(ev), "utf8") +
      SUBMISSION_PREFLIGHT_EVENT_OVERHEAD_BYTES;
  }
  return total;
}

function isWorkspaceCoordinates(value: unknown): value is WorkspaceCoordinates {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const c = value as Record<string, unknown>;
  return (
    typeof c.projectNamespace === "string" &&
    typeof c.worktreeId === "string" &&
    typeof c.taskStreamId === "string" &&
    typeof c.workspaceEpochId === "string"
  );
}

function findVerifiedExecutionReceipt(
  workspace: string,
  handle: WorkspaceKernelHandle,
  receiptId: string,
  nowMs: number,
): ScopedExecutionReceipt | null {
  const sidecar = loadM2Sidecar(workspace);
  for (const r of sidecar.executionReceipts ?? []) {
    if (
      r.receiptId === receiptId &&
      r.mintedByChannel === "tool_execution" &&
      r.projectNamespace === handle.projectNamespace
    ) {
      if (r.grantId === undefined) {
        return r;
      }
      const gen = r.grantGeneration ?? handle.grant.generation;
      if (
        handle.repo.isSourceGrantActive(r.grantId, gen, nowMs, {
          projectNamespace: handle.projectNamespace,
        })
      ) {
        return r;
      }
    }
  }
  return null;
}

export function parsePendingConsolidationPlan(
  writesJson: string,
): PendingConsolidationPlan | null {
  if (!hasPendingConsolidationPlan(writesJson)) {
    return null;
  }
  try {
    const parsed = JSON.parse(writesJson) as { pendingPlan?: unknown };
    const pp = parsed.pendingPlan as Record<string, unknown> | undefined;
    if (
      !pp ||
      typeof pp.commitId !== "string" ||
      typeof pp.settlePayloadDigest !== "string" ||
      !Array.isArray(pp.events) ||
      !Array.isArray(pp.newRevisions) ||
      !Array.isArray(pp.newLifecycles) ||
      !Array.isArray(pp.newEvidenceEdges) ||
      typeof pp.nowMs !== "number"
    ) {
      return null;
    }
    const coords = isWorkspaceCoordinates(pp.coords) ? pp.coords : undefined;
    return {
      ...(coords !== undefined ? { coords } : {}),
      commitId: pp.commitId,
      settlePayloadDigest: pp.settlePayloadDigest,
      events: pp.events as readonly PlannedConsolidationEvent[],
      newRevisions: pp.newRevisions as readonly NoteRevisionRecord[],
      newLifecycles: pp.newLifecycles as readonly RecallLifecycleRecord[],
      newEvidenceEdges: pp.newEvidenceEdges as readonly EvidenceEdgeRecord[],
      nowMs: pp.nowMs,
    };
  } catch {
    return null;
  }
}

function buildCleanWritesJson(writes: ConsolidationWritesRecord): string {
  return JSON.stringify({
    revisionIds: writes.revisionIds,
    linkIds: writes.linkIds,
    rawTransitions: writes.rawTransitions,
    ...(writes.tiers !== undefined ? { tiers: writes.tiers } : {}),
    ...(writes.autoWritten !== undefined ? { autoWritten: writes.autoWritten } : {}),
  });
}

function publishPendingConsolidationPlan(
  handle: WorkspaceKernelHandle,
  runId: string,
  pendingPlan: PendingConsolidationPlan,
): ConsolidationGateFailure | null {
  const currentRun = handle.repo.getConsolidationRun(handle.projectNamespace, runId);
  if (currentRun === null || currentRun.revertedAt !== null) {
    return { status: "unavailable", reason: "run_reverted" };
  }
  if (pendingPlan.newRevisions.length === 0) {
    return null;
  }
  const targetCoords = pendingPlan.coords ?? handle.coords;
  const dispositions: EventDisposition[] = [];
  const eventPayloadDigests: Record<string, string> = {};

  for (const ev of pendingPlan.events) {
    const ing = handle.kernel.ingest({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords: targetCoords,
      principal: handle.grant.principal,
      grantId: handle.grant.grantId,
      eventId: ev.eventId,
      intent: "observe",
      authority: "quoted_data",
      sourceKind: "chat",
      text: ev.summaryText,
      observedAt: pendingPlan.nowMs,
      tags: ev.tags,
    });
    if (ing.status !== "accepted" && ing.status !== "duplicate") {
      if (ing.status === "revoked") {
        return { status: "grant_revoked" };
      }
      return { status: "unavailable", reason: `ingest_${ing.status}:${ing.reason}` };
    }
    dispositions.push({
      eventId: ev.eventId,
      sequence: ing.event.sequence,
      kind: "published_revision",
      publishedRevisionId: ev.revisionId,
    });
    eventPayloadDigests[ev.eventId] = ing.event.payloadDigest;
  }

  const stream = handle.repo.getStreamEpoch(targetCoords);
  if (!stream) {
    return { status: "unavailable", reason: "stream_epoch_not_found" };
  }

  const settled = handle.kernel.settle({
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    coords: targetCoords,
    principal: handle.grant.principal,
    grantId: handle.grant.grantId,
    expectedGrantGeneration: handle.grant.generation,
    expectedSnapshotRevision: stream.snapshotRevision,
    commitId: pendingPlan.commitId,
    writerId: "consolidation",
    dispositions,
    payloadDigest: pendingPlan.settlePayloadDigest,
    eventPayloadDigests,
    newRevisions: pendingPlan.newRevisions,
    newLifecycles: pendingPlan.newLifecycles,
    newEvidenceEdges: pendingPlan.newEvidenceEdges,
    alignToHead: true,
    nowMs: pendingPlan.nowMs,
  });

  if (settled.status !== "published" && settled.status !== "already_applied") {
    if (settled.status === "revoked") {
      return { status: "grant_revoked" };
    }
    return {
      status: "unavailable",
      reason: `settle_${settled.status}:${settled.reason}`,
    };
  }
  return null;
}

function checkFinalizeConsolidationResult(
  fin: FinalizeConsolidationRunResult,
): ConsolidationGateFailure | null {
  if (fin.status === "finalized") {
    return null;
  }
  if (fin.status === "not_found") {
    return {
      status: "unavailable",
      reason: "finalize_consolidation_run_not_found",
    };
  }
  if (fin.run.revertedAt !== null) {
    return { status: "unavailable", reason: "run_reverted" };
  }
  if (
    hasAnyPendingPlanKey(fin.run.writesJson) ||
    parseSavedRunOutput(fin.run.verificationJson, fin.run.writesJson) === null
  ) {
    return { status: "unavailable", reason: "corrupt_consolidation_run_record" };
  }
  return null;
}

function completePendingConsolidationRun(
  handle: WorkspaceKernelHandle,
  run: ConsolidationRunRecord,
):
  | {
      readonly ok: true;
      readonly results: readonly VerifiedResultSummary[];
      readonly writes: ConsolidationWritesRecord;
    }
  | { readonly ok: false; readonly failure: ConsolidationGateFailure } {
  const parsed = parseSavedRunOutput(run.verificationJson, run.writesJson);
  const pendingPlan = parsePendingConsolidationPlan(run.writesJson);
  if (parsed === null || pendingPlan === null) {
    return {
      ok: false,
      failure: { status: "unavailable", reason: "corrupt_pending_consolidation_run" },
    };
  }
  const plannedRevIds = new Set<string>();
  for (const rev of pendingPlan.newRevisions) {
    if (typeof rev?.revisionId !== "string" || rev.revisionId.length === 0) {
      return {
        ok: false,
        failure: { status: "unavailable", reason: "corrupt_pending_consolidation_run" },
      };
    }
    plannedRevIds.add(rev.revisionId);
  }
  const listedRevIds = new Set<string>();
  for (const revId of parsed.writes.revisionIds) {
    if (typeof revId !== "string" || revId.length === 0) {
      return {
        ok: false,
        failure: { status: "unavailable", reason: "corrupt_pending_consolidation_run" },
      };
    }
    listedRevIds.add(revId);
  }
  if (plannedRevIds.size !== listedRevIds.size) {
    return {
      ok: false,
      failure: { status: "unavailable", reason: "corrupt_pending_consolidation_run" },
    };
  }
  for (const revId of listedRevIds) {
    if (!plannedRevIds.has(revId)) {
      return {
        ok: false,
        failure: { status: "unavailable", reason: "corrupt_pending_consolidation_run" },
      };
    }
  }
  let pubFail: ConsolidationGateFailure | null;
  try {
    pubFail = publishPendingConsolidationPlan(handle, run.runId, pendingPlan);
  } catch (err) {
    return {
      ok: false,
      failure: {
        status: "unavailable",
        reason: err instanceof Error ? err.message : "publish_consolidation_plan_failed",
      },
    };
  }
  if (pubFail !== null) {
    return { ok: false, failure: pubFail };
  }
  try {
    const cleanWritesJson = buildCleanWritesJson(parsed.writes);
    const fin = handle.repo.finalizeConsolidationRun(
      handle.projectNamespace,
      run.runId,
      cleanWritesJson,
    );
    const finFail = checkFinalizeConsolidationResult(fin);
    if (finFail !== null) {
      return { ok: false, failure: finFail };
    }
    return { ok: true, results: parsed.results, writes: parsed.writes };
  } catch (err) {
    return {
      ok: false,
      failure: {
        status: "unavailable",
        reason: err instanceof Error ? err.message : "finalize_consolidation_run_failed",
      },
    };
  }
}

/**
 * Completes any interrupted consolidation runs (identified by `pendingPlan` inside `writes_json`)
 * by idempotently replaying settlement and finalizing their run records.
 * Failures are isolated per run into `failedRunIds` so one stuck run never blocks unrelated work (N6.2 §2).
 */
export function recoverPendingConsolidationRuns(
  handle: WorkspaceKernelHandle,
  excludeRunId?: string,
): {
  readonly ok: true;
  readonly recoveredRunIds: readonly string[];
  readonly failedRunIds: readonly string[];
} {
  const pendingRuns = handle.repo.listPendingConsolidationRuns(handle.projectNamespace);
  const recoveredRunIds: string[] = [];
  const failedRunIds: string[] = [];
  for (const run of pendingRuns) {
    if (excludeRunId !== undefined && run.runId === excludeRunId) {
      continue;
    }
    try {
      const completed = completePendingConsolidationRun(handle, run);
      if (completed.ok) {
        recoveredRunIds.push(run.runId);
      } else {
        failedRunIds.push(run.runId);
      }
    } catch {
      failedRunIds.push(run.runId);
    }
  }
  return { ok: true, recoveredRunIds, failedRunIds };
}

function collectClusterTags(items: readonly RawItemRecord[]): string[] {
  const unique = new Set<string>();
  for (const item of items) {
    for (const t of item.tags) {
      unique.add(t);
    }
  }
  return [...unique].sort();
}

function parseSavedRunOutput(
  verificationJson: string,
  writesJson: string,
): {
  readonly results: readonly VerifiedResultSummary[];
  readonly writes: ConsolidationWritesRecord;
} | null {
  try {
    const parsedVer = JSON.parse(verificationJson) as { results?: unknown };
    const parsedWrites = JSON.parse(writesJson) as {
      revisionIds?: unknown;
      linkIds?: unknown;
      rawTransitions?: unknown;
      tiers?: unknown;
      autoWritten?: unknown;
    };
    if (
      typeof parsedVer !== "object" ||
      parsedVer === null ||
      Array.isArray(parsedVer) ||
      !Array.isArray(parsedVer.results) ||
      typeof parsedWrites !== "object" ||
      parsedWrites === null ||
      Array.isArray(parsedWrites) ||
      !Array.isArray(parsedWrites.revisionIds) ||
      !Array.isArray(parsedWrites.linkIds) ||
      !Array.isArray(parsedWrites.rawTransitions)
    ) {
      return null;
    }
    for (const entry of parsedVer.results) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        return null;
      }
    }
    const tiers =
      typeof parsedWrites.tiers === "object" &&
      parsedWrites.tiers !== null &&
      !Array.isArray(parsedWrites.tiers)
        ? (parsedWrites.tiers as Record<string, "auto" | "proposal">)
        : undefined;
    const autoWritten =
      typeof parsedWrites.autoWritten === "number" ? parsedWrites.autoWritten : undefined;
    return {
      results: parsedVer.results as VerifiedResultSummary[],
      writes: {
        revisionIds: parsedWrites.revisionIds as string[],
        linkIds: parsedWrites.linkIds as string[],
        rawTransitions: parsedWrites.rawTransitions as ConsolidationWritesRecord["rawTransitions"],
        ...(tiers !== undefined ? { tiers } : {}),
        ...(autoWritten !== undefined ? { autoWritten } : {}),
      },
    };
  } catch {
    return null;
  }
}

function countAutoWrittenInRunJson(writesJson: string): number {
  try {
    const parsed = JSON.parse(writesJson) as {
      autoWritten?: unknown;
      tiers?: unknown;
    };
    if (typeof parsed?.autoWritten === "number" && Number.isFinite(parsed.autoWritten)) {
      return Math.max(0, Math.floor(parsed.autoWritten));
    }
    if (typeof parsed?.tiers === "object" && parsed.tiers !== null && !Array.isArray(parsed.tiers)) {
      let count = 0;
      for (const val of Object.values(parsed.tiers as Record<string, unknown>)) {
        if (val === "auto") count += 1;
      }
      return count;
    }
  } catch {
    // Ignore malformed historic writes_json rows.
  }
  return 0;
}

export interface SuggestedPressureSummary {
  readonly rawPending: number;
  readonly dynamicBytes: number;
  readonly suggested: true;
}

/**
 * Strictly read-only consolidation pressure check.
 * Returns { rawPending, dynamicBytes, suggested: true } only when authorized and at/above thresholds;
 * returns null otherwise without ever writing to the notebook.
 */
export function readSuggestedPressure(input: {
  readonly workspace: string;
  readonly principal: string;
  readonly thresholds?: ConsolidationThresholds;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}): SuggestedPressureSummary | null {
  const nowMs = input.nowMs ?? Date.now();
  const thresholds = input.thresholds ?? DEFAULT_CONSOLIDATION_THRESHOLDS;
  const opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
    nowMs,
  });
  if (opened.status !== "ok") {
    return null;
  }
  const handle = opened.handle;
  try {
    if (validateHandleGate(handle, input.principal, nowMs) !== null) {
      return null;
    }
    const rawPending = handle.repo.countOpenRawItems(handle.projectNamespace);
    const view = handle.kernel.readConsolidationView({
      coords: handle.coords,
      principal: handle.grant.principal,
      grantId: handle.grant.grantId,
      destination: handle.grant.destination,
      requiredPurposes: ["host_compose"],
      includeTagCatalogue: false,
      nowMs,
    });
    if (view.status !== "ok") {
      return null;
    }
    const pressure = computeConsolidationPressure({
      rawPending,
      dynamicBytes: view.dynamicBytes,
      thresholds,
    });
    if (!pressure.suggested) {
      return null;
    }
    return {
      rawPending: pressure.rawPending,
      dynamicBytes: pressure.dynamicBytes,
      suggested: true,
    };
  } catch {
    return null;
  } finally {
    handle.close();
  }
}

/**
 * Registers a raw item in the notebook ledger without ever storing the raw text.
 */
export function addRawItemForWorkspace(input: {
  readonly workspace: string;
  readonly principal: string;
  readonly kind: McpRawKind;
  readonly text: string;
  readonly tags?: readonly string[];
  readonly pointer?: string;
  readonly thresholds?: ConsolidationThresholds;
  readonly rawRetentionDays?: number;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}): AddRawItemWorkspaceResult {
  const nowMs = input.nowMs ?? Date.now();
  const thresholds = input.thresholds ?? DEFAULT_CONSOLIDATION_THRESHOLDS;
  const retentionDays = input.rawRetentionDays ?? DEFAULT_RAW_RETENTION_DAYS;

  const gateFail = checkReadOnlyWorkspaceGate(
    input.workspace,
    input.principal,
    nowMs,
    input.workspaceObservation,
  );
  if (gateFail !== null) {
    return gateFail;
  }

  let handle: WorkspaceKernelHandle;
  try {
    handle = openWorkspaceKernel(input.workspace, {
      principal: input.principal,
      observation: input.workspaceObservation,
      requireExistingGrant: true,
    });
  } catch (err) {
    return {
      status: "unavailable",
      reason: err instanceof Error ? err.message : "storage_unavailable",
    };
  }

  try {
    const liveFail = validateHandleGate(handle, input.principal, nowMs);
    if (liveFail !== null) {
      return liveFail;
    }

    handle.repo.fadeExpiredRawItems(
      handle.projectNamespace,
      nowMs - retentionDays * MS_PER_DAY,
      nowMs,
    );

    const pointer = input.pointer !== undefined ? input.pointer.trim() : "";
    const receiptId = input.kind === "command_receipt" ? extractReceiptPointerId(pointer) : null;
    const verifiedReceipt =
      receiptId !== null
        ? findVerifiedExecutionReceipt(input.workspace, handle, receiptId, nowMs)
        : null;
    const hasVerifiedReceipt = verifiedReceipt !== null;

    // Hash text once and never retain or persist raw text anywhere.
    // Verified command_receipt items use a disjoint identity namespace with code-point-encoded receiptId,
    // while unverified command_receipt caller text uses a separate caller-text namespace (N6.2 §5).
    const identityText =
      verifiedReceipt !== null
        ? `${VERIFIED_RECEIPT_IDENTITY_PREFIX}${canonicalJsonNfc({
            receiptIdCodePoints: encodeCodePointsHex(verifiedReceipt.receiptId),
            command: verifiedReceipt.command,
            exitCode: verifiedReceipt.exitCode,
            outputExcerpt: verifiedReceipt.outputExcerpt,
          })}`
        : input.kind === "command_receipt"
          ? `${CALLER_TEXT_IDENTITY_PREFIX}${normalizeRawField(input.text)}`
          : input.text;
    const { rawId, contentHash } = computeRawItemIdentity(input.kind, identityText);
    const { sourceKind, sourceTrust } = mapMcpRawSource(input.kind, hasVerifiedReceipt);
    const normalizedTags = normalizeRawTags(input.tags);
    const pointerStatus = initialPointerStatus(pointer);

    const upserted = handle.repo.upsertRawItem({
      rawId,
      projectNamespace: handle.projectNamespace,
      sourceKind,
      sourceTrust,
      contentHash,
      evidencePointer: pointer,
      pointerStatus,
      pointerCheckedAt: null,
      tags: normalizedTags,
      maxOpenItems: RAW_LEDGER_MAX_OPEN_ITEMS,
      nowMs,
    });

    const rawPending = handle.repo.countOpenRawItems(handle.projectNamespace);
    const view = handle.kernel.readConsolidationView({
      coords: handle.coords,
      principal: handle.grant.principal,
      grantId: handle.grant.grantId,
      destination: handle.grant.destination,
      requiredPurposes: ["host_compose"],
      includeTagCatalogue: false,
      nowMs,
    });
    if (view.status !== "ok") {
      if (view.status === "revoked") {
        return { status: "grant_revoked" };
      }
      return { status: "unavailable", reason: view.reason };
    }

    const pressure = computeConsolidationPressure({
      rawPending,
      dynamicBytes: view.dynamicBytes,
      thresholds,
    });

    if (upserted.status === "ledger_full") {
      return {
        status: "ledger_full",
        pressure,
        consolidateSuggested: pressure.suggested,
      };
    }

    return {
      status: "ok",
      rawId: upserted.item.rawId,
      deduplicated: upserted.deduplicated,
      pressure,
      consolidateSuggested: pressure.suggested,
    };
  } finally {
    handle.close();
  }
}

function persistRawPointerUpdates(input: {
  readonly workspace: string;
  readonly principal: string;
  readonly projectNamespace: string;
  readonly updates: readonly UpdateRawPointerInput[];
  readonly initialGrant: ExpectedGrantSnapshot;
  readonly observation?: WorkspaceObservation;
  readonly nowMs: number;
}): ConsolidationGateFailure | null {
  if (input.updates.length === 0) {
    return null;
  }
  try {
    const rw = openWorkspaceKernel(input.workspace, {
      principal: input.principal,
      observation: input.observation,
      requireExistingGrant: true,
    });
    try {
      const postGateFail = validateHandleGate(rw, input.principal, input.nowMs);
      if (postGateFail !== null) {
        return postGateFail;
      }
      if (
        rw.grant.grantId !== input.initialGrant.grantId ||
        rw.grant.generation !== input.initialGrant.generation
      ) {
        return { status: "grant_revoked" };
      }
      rw.repo.updateRawItemPointers(input.projectNamespace, input.updates);
    } finally {
      rw.close();
    }
  } catch {
    // Pointer check persistence is best-effort metadata; never block or downgrade consolidation.
  }
  return null;
}

/**
 * Deterministically prepares a read-only consolidation package for the oldest cluster of open raw items.
 * Updates pointer_status / pointer_checked_at only when a workspace-relative pointer is unchecked or > 1 day old.
 */
export function prepareConsolidationForWorkspace(input: {
  readonly workspace: string;
  readonly principal: string;
  readonly maxRawItems?: number;
  readonly thresholds?: ConsolidationThresholds;
  readonly rawRetentionDays?: number;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}): PrepareConsolidationWorkspaceResult {
  const startWallMs = Date.now();
  const nowMs = input.nowMs ?? startWallMs;
  const currentNowMs = (): number =>
    input.nowMs === undefined
      ? Date.now()
      : Math.max(input.nowMs, input.nowMs + Math.max(0, Date.now() - startWallMs));
  const thresholds = input.thresholds ?? DEFAULT_CONSOLIDATION_THRESHOLDS;
  const retentionDays = input.rawRetentionDays ?? DEFAULT_RAW_RETENTION_DAYS;
  const fadeCutoffMs = nowMs - retentionDays * MS_PER_DAY;
  const maxRawItems = input.maxRawItems ?? CONSOLIDATION_DEFAULT_MAX_RAW_ITEMS;

  let opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
    nowMs,
  });
  if (opened.status === "blank") {
    return { status: "no_authorized_notebook" };
  }
  if (opened.status === "unavailable") {
    return { status: "unavailable", reason: opened.reason };
  }
  if (opened.status === "revoked") {
    return opened.grantPrincipal !== input.principal
      ? { status: "principal_mismatch" }
      : { status: "grant_revoked" };
  }

  let initialGrant: ExpectedGrantSnapshot;
  // Lazy fade check: only open a writable handle when at least one `new` raw item has expired.
  let needsFade = false;
  try {
    const liveFail = validateHandleGate(opened.handle, input.principal, nowMs);
    if (liveFail !== null) {
      opened.handle.close();
      return liveFail;
    }
    initialGrant = {
      grantId: opened.handle.grant.grantId,
      generation: opened.handle.grant.generation,
    };
    const probeItems = opened.handle.repo.listOpenRawItems(opened.handle.projectNamespace);
    needsFade = probeItems.some(
      (item) => item.status === "new" && item.lastSeenAt < fadeCutoffMs,
    );
  } catch (err) {
    opened.handle.close();
    return {
      status: "unavailable",
      reason: err instanceof Error ? err.message : "storage_unavailable",
    };
  }

  if (needsFade) {
    opened.handle.close();
    try {
      const rw = openWorkspaceKernel(input.workspace, {
        principal: input.principal,
        observation: input.workspaceObservation,
        requireExistingGrant: true,
      });
      try {
        const liveFail = validateHandleGate(rw, input.principal, currentNowMs());
        if (liveFail !== null) {
          return liveFail;
        }
        if (
          rw.grant.grantId !== initialGrant.grantId ||
          rw.grant.generation !== initialGrant.generation
        ) {
          return { status: "grant_revoked" };
        }
        rw.repo.fadeExpiredRawItems(rw.projectNamespace, fadeCutoffMs, nowMs);
      } finally {
        rw.close();
      }
    } catch (err) {
      return {
        status: "unavailable",
        reason: err instanceof Error ? err.message : "storage_unavailable",
      };
    }

    opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
      observation: input.workspaceObservation,
      nowMs: currentNowMs(),
    });
    if (opened.status === "blank") {
      return { status: "no_authorized_notebook" };
    }
    if (opened.status === "unavailable") {
      return { status: "unavailable", reason: opened.reason };
    }
    if (opened.status === "revoked") {
      return opened.grantPrincipal !== input.principal
        ? { status: "principal_mismatch" }
        : { status: "grant_revoked" };
    }
  }

  let pointerUpdatesToPersist: UpdateRawPointerInput[] = [];
  let projectNamespaceForPointers = "";
  let updatedCluster: RawItemRecord[] | null = null;
  let openItemsCount = 0;
  const deliveredRevisionIds = new Set<string>();
  let finalResult: PrepareConsolidationWorkspaceResult | null = null;

  const handle = opened.handle;
  try {
    const liveFail = validateHandleGate(handle, input.principal, currentNowMs());
    if (liveFail !== null) {
      return liveFail;
    }
    if (
      handle.grant.grantId !== initialGrant.grantId ||
      handle.grant.generation !== initialGrant.generation
    ) {
      return { status: "grant_revoked" };
    }

    const openItems = handle.repo.listOpenRawItems(handle.projectNamespace);
    if (openItems.length === 0) {
      const view = handle.kernel.readConsolidationView({
        coords: handle.coords,
        principal: handle.grant.principal,
        grantId: handle.grant.grantId,
        destination: handle.grant.destination,
        requiredPurposes: ["host_compose"],
        includeTagCatalogue: false,
        nowMs: currentNowMs(),
      });
      if (view.status !== "ok") {
        return view.status === "revoked"
          ? { status: "grant_revoked" }
          : { status: "unavailable", reason: view.reason };
      }
      const pressure = computeConsolidationPressure({
        rawPending: 0,
        dynamicBytes: view.dynamicBytes,
        thresholds,
      });
      finalResult = {
        status: "nothing_to_consolidate",
        pressure,
        consolidateSuggested: pressure.suggested,
      };
    } else {
      const rawCluster = selectFirstRawCluster(openItems, maxRawItems);
      const checkedCluster: RawItemRecord[] = [];
      const updates: UpdateRawPointerInput[] = [];

      for (const item of rawCluster) {
        const needsCheck =
          !isNonPathPointer(item.evidencePointer) &&
          (item.pointerStatus === "unchecked" ||
            item.pointerCheckedAt === null ||
            nowMs - item.pointerCheckedAt >= RAW_POINTER_RECHECK_MS);
        if (needsCheck) {
          const nextStatus = checkWorkspaceRelativePointer(input.workspace, item.evidencePointer);
          updates.push({
            rawId: item.rawId,
            pointerStatus: nextStatus,
            pointerCheckedAt: nowMs,
          });
          checkedCluster.push({
            ...item,
            pointerStatus: nextStatus,
            pointerCheckedAt: nowMs,
          });
        } else {
          checkedCluster.push(item);
        }
      }

      updatedCluster = checkedCluster;
      openItemsCount = openItems.length;
      pointerUpdatesToPersist = updates;
      projectNamespaceForPointers = handle.projectNamespace;
    }
  } finally {
    handle.close();
  }

  // Persist freshly checked pointer statuses BEFORE reading corrections, visible revisions, or tag table (N6.4 §1.6).
  if (updatedCluster !== null) {
    const pointerGateFail = persistRawPointerUpdates({
      workspace: input.workspace,
      principal: input.principal,
      projectNamespace: projectNamespaceForPointers,
      updates: pointerUpdatesToPersist,
      initialGrant,
      observation: input.workspaceObservation,
      nowMs: currentNowMs(),
    });
    if (pointerGateFail !== null) {
      return pointerGateFail;
    }

    const postOpened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
      observation: input.workspaceObservation,
      nowMs: currentNowMs(),
    });
    if (postOpened.status === "blank") {
      return { status: "no_authorized_notebook" };
    }
    if (postOpened.status === "unavailable") {
      return { status: "unavailable", reason: postOpened.reason };
    }
    if (postOpened.status === "revoked") {
      return postOpened.grantPrincipal !== input.principal
        ? { status: "principal_mismatch" }
        : { status: "grant_revoked" };
    }

    try {
      const postGateFail = validateHandleGate(postOpened.handle, input.principal, currentNowMs());
      if (postGateFail !== null) {
        return postGateFail;
      }
      if (
        postOpened.handle.grant.grantId !== initialGrant.grantId ||
        postOpened.handle.grant.generation !== initialGrant.generation
      ) {
        return { status: "grant_revoked" };
      }

      const clusterTags = collectClusterTags(updatedCluster);
      let pageLimit = CORRECTION_PAGE_INITIAL;
      let chosenView: Extract<
        ReturnType<WorkspaceKernelHandle["kernel"]["readConsolidationView"]>,
        { readonly status: "ok" }
      > | null = null;
      let recentCorrections: RecentCorrectionSummary[] = [];

      // N6.2 §4: Paginate corrections (50, 200, 800, ...) and re-read visibility AFTER each correction read.
      while (true) {
        const rawCorrections = postOpened.handle.repo.listRecentCorrections(
          postOpened.handle.projectNamespace,
          pageLimit,
        );
        const checkNow = currentNowMs();
        const freshOpened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
          observation: input.workspaceObservation,
          nowMs: checkNow,
        });
        if (freshOpened.status === "blank") {
          return { status: "no_authorized_notebook" };
        }
        if (freshOpened.status === "unavailable") {
          return { status: "unavailable", reason: freshOpened.reason };
        }
        if (freshOpened.status === "revoked") {
          return freshOpened.grantPrincipal !== input.principal
            ? { status: "principal_mismatch" }
            : { status: "grant_revoked" };
        }
        let freshView: ReturnType<WorkspaceKernelHandle["kernel"]["readConsolidationView"]>;
        try {
          const freshGateFail = validateHandleGate(freshOpened.handle, input.principal, checkNow);
          if (freshGateFail !== null) {
            return freshGateFail;
          }
          if (
            freshOpened.handle.grant.grantId !== initialGrant.grantId ||
            freshOpened.handle.grant.generation !== initialGrant.generation
          ) {
            return { status: "grant_revoked" };
          }
          freshView = freshOpened.handle.kernel.readConsolidationView({
            coords: freshOpened.handle.coords,
            principal: freshOpened.handle.grant.principal,
            grantId: freshOpened.handle.grant.grantId,
            destination: freshOpened.handle.grant.destination,
            requiredPurposes: ["host_compose"],
            clusterTags,
            includeTagCatalogue: true,
            nowMs: checkNow,
          });
        } finally {
          freshOpened.handle.close();
        }
        if (freshView.status !== "ok") {
          return freshView.status === "revoked"
            ? { status: "grant_revoked" }
            : { status: "unavailable", reason: freshView.reason };
        }
        const visibleCorrections = rawCorrections.filter((c) =>
          freshView.visibleRevisionIds.has(c.revisionId),
        );
        chosenView = freshView;
        recentCorrections = visibleCorrections.slice(0, CONSOLIDATION_MAX_RECENT_CORRECTIONS);
        if (
          recentCorrections.length >= CONSOLIDATION_MAX_RECENT_CORRECTIONS ||
          rawCorrections.length < pageLimit
        ) {
          break;
        }
        pageLimit *= CORRECTION_PAGE_MULTIPLIER;
      }

      const pkg = buildConsolidationPackage({
        rawItems: updatedCluster,
        relatedNotes: chosenView.relatedNotes,
        recentCorrections,
        tagCatalogue: chosenView.tagCatalogue,
        maxPackageBytes: thresholds.maxPackageBytes,
      });
      const pressure = computeConsolidationPressure({
        rawPending: openItemsCount,
        dynamicBytes: chosenView.dynamicBytes,
        thresholds,
      });

      for (const n of pkg.relatedNotes) {
        deliveredRevisionIds.add(n.revisionId);
      }
      for (let i = 0; i < pkg.recentCorrections.length && i < recentCorrections.length; i += 1) {
        deliveredRevisionIds.add(recentCorrections[i]!.revisionId);
      }
      finalResult = {
        status: "ok",
        package: pkg,
        pressure,
        consolidateSuggested: pressure.suggested,
      };
    } finally {
      postOpened.handle.close();
    }
  }

  // Final live-clock + grant-generation + delivered-revision visibility verification (N6.2 §4, N6.3 §4).
  const finalNowMs = currentNowMs();
  const finalOpened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
    nowMs: finalNowMs,
  });
  if (finalOpened.status === "blank") {
    return { status: "no_authorized_notebook" };
  }
  if (finalOpened.status === "unavailable") {
    return { status: "unavailable", reason: finalOpened.reason };
  }
  if (finalOpened.status === "revoked") {
    return finalOpened.grantPrincipal !== input.principal
      ? { status: "principal_mismatch" }
      : { status: "grant_revoked" };
  }
  try {
    const finalGateFail = validateHandleGate(finalOpened.handle, input.principal, finalNowMs);
    if (finalGateFail !== null) {
      return finalGateFail;
    }
    if (
      finalOpened.handle.grant.grantId !== initialGrant.grantId ||
      finalOpened.handle.grant.generation !== initialGrant.generation
    ) {
      return { status: "grant_revoked" };
    }
    if (deliveredRevisionIds.size > 0) {
      const finalView = finalOpened.handle.kernel.readConsolidationView({
        coords: finalOpened.handle.coords,
        principal: finalOpened.handle.grant.principal,
        grantId: finalOpened.handle.grant.grantId,
        destination: finalOpened.handle.grant.destination,
        requiredPurposes: ["host_compose"],
        includeTagCatalogue: false,
        nowMs: finalNowMs,
      });
      if (finalView.status !== "ok") {
        return finalView.status === "revoked"
          ? { status: "grant_revoked" }
          : { status: "unavailable", reason: finalView.reason };
      }
      for (const revId of deliveredRevisionIds) {
        if (!finalView.visibleRevisionIds.has(revId)) {
          return { status: "grant_revoked" };
        }
      }
    }
  } finally {
    finalOpened.handle.close();
  }

  return finalResult!;
}

/**
 * Verifies and deterministically commits a consolidation submission.
 * - Replays return the stored run identically with `replayed: true`.
 * - Crashes between Phase 1 (kernel.settle) and Phase 2 (repo.recordConsolidationRun)
 *   are healed cleanly on replay with `replayed: false`.
 */
export function submitConsolidationForWorkspace(input: {
  readonly workspace: string;
  readonly principal: string;
  readonly packageId: string;
  readonly rawIds: readonly string[];
  readonly results: readonly unknown[];
  readonly thresholds?: ConsolidationThresholds;
  readonly autoWrite?: WorkspaceAutoWriteConfig;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}): SubmitConsolidationWorkspaceResult {
  const nowMs = input.nowMs ?? Date.now();
  const thresholds = input.thresholds ?? DEFAULT_CONSOLIDATION_THRESHOLDS;
  const autoWriteCfg = input.autoWrite ?? DEFAULT_AUTO_WRITE_CONFIG;

  const gateFail = checkReadOnlyWorkspaceGate(
    input.workspace,
    input.principal,
    nowMs,
    input.workspaceObservation,
  );
  if (gateFail !== null) {
    return gateFail;
  }

  const canonicalEntries = canonicalizeSubmitResults(input.results);
  const { runId, runSuffix, aiOutputHash } = computeConsolidationRunIdentity(
    input.packageId,
    canonicalEntries,
  );

  let handle: WorkspaceKernelHandle;
  try {
    handle = openWorkspaceKernel(input.workspace, {
      principal: input.principal,
      observation: input.workspaceObservation,
      requireExistingGrant: true,
    });
  } catch (err) {
    return {
      status: "unavailable",
      reason: err instanceof Error ? err.message : "storage_unavailable",
    };
  }

  try {
    const liveFail = validateHandleGate(handle, input.principal, nowMs);
    if (liveFail !== null) {
      return liveFail;
    }

    // 1. Replay, pending recovery for THIS runId, and reverted check BEFORE staleness check.
    const existingRun = handle.repo.getConsolidationRun(handle.projectNamespace, runId);
    if (existingRun !== null) {
      if (existingRun.revertedAt !== null) {
        return { status: "run_reverted" };
      }
      if (hasPendingConsolidationPlan(existingRun.writesJson)) {
        const completed = completePendingConsolidationRun(handle, existingRun);
        if (!completed.ok) {
          return completed.failure;
        }
        return {
          status: "ok",
          runId: existingRun.runId,
          replayed: false,
          results: completed.results,
          writes: completed.writes,
        };
      }
      if (hasAnyPendingPlanKey(existingRun.writesJson)) {
        return { status: "unavailable", reason: "corrupt_consolidation_run_record" };
      }
      const parsed = parseSavedRunOutput(existingRun.verificationJson, existingRun.writesJson);
      if (parsed === null) {
        return { status: "unavailable", reason: "corrupt_consolidation_run_record" };
      }
      return {
        status: "ok",
        runId: existingRun.runId,
        replayed: true,
        results: parsed.results,
        writes: parsed.writes,
      };
    }

    // 1b. Complete any OTHER interrupted runs before checking open raw items or rebuilding packages.
    // Failures are isolated so a stuck unrelated run never blocks this submission (N6.2 §2).
    recoverPendingConsolidationRuns(handle, runId);

    // 2. Fetch submitted rawIds and confirm all exist and remain open (new/clustered).
    const foundRaw = handle.repo.getRawItemsByIds(handle.projectNamespace, input.rawIds);
    const rawItemsById = new Map<string, RawItemRecord>();
    for (const item of foundRaw) {
      if (item.status === "new" || item.status === "clustered") {
        rawItemsById.set(item.rawId, item);
      }
    }
    if (rawItemsById.size !== input.rawIds.length) {
      return { status: "package_stale" };
    }
    const openRawForPkg = [...rawItemsById.values()];

    // 3. Rebuild package on the current read view with paginated post-read visibility filtering (N6.2 §4).
    const runSourceRef = `consolidation-run://${runId}`;
    const clusterTags = collectClusterTags(openRawForPkg);
    let pageLimit = CORRECTION_PAGE_INITIAL;
    let view: Extract<
      ReturnType<WorkspaceKernelHandle["kernel"]["readConsolidationView"]>,
      { readonly status: "ok" }
    > | null = null;
    let recentCorrections: RecentCorrectionSummary[] = [];

    while (true) {
      const rawCorrections = handle.repo.listRecentCorrections(
        handle.projectNamespace,
        pageLimit,
      );
      const nextView = handle.kernel.readConsolidationView({
        coords: handle.coords,
        principal: handle.grant.principal,
        grantId: handle.grant.grantId,
        destination: handle.grant.destination,
        requiredPurposes: ["host_compose"],
        clusterTags,
        includeTagCatalogue: true,
        includeVerificationData: true,
        excludeSourceRef: runSourceRef,
        nowMs,
      });
      if (nextView.status !== "ok") {
        return nextView.status === "revoked"
          ? { status: "grant_revoked" }
          : { status: "unavailable", reason: nextView.reason };
      }
      const visibleCorrections = rawCorrections.filter((c) =>
        nextView.visibleRevisionIds.has(c.revisionId),
      );
      view = nextView;
      recentCorrections = visibleCorrections.slice(0, CONSOLIDATION_MAX_RECENT_CORRECTIONS);
      if (
        recentCorrections.length >= CONSOLIDATION_MAX_RECENT_CORRECTIONS ||
        rawCorrections.length < pageLimit
      ) {
        break;
      }
      pageLimit *= CORRECTION_PAGE_MULTIPLIER;
    }

    const rebuiltPkg = buildConsolidationPackage({
      rawItems: openRawForPkg,
      relatedNotes: view.relatedNotes,
      recentCorrections,
      tagCatalogue: view.tagCatalogue,
      maxPackageBytes: thresholds.maxPackageBytes,
    });
    if (rebuiltPkg.packageId !== input.packageId) {
      return { status: "package_stale" };
    }

    // 4. Execute the 8 verification checks independently for every result.
    const verified = verifyConsolidationSubmission(canonicalEntries, {
      pkg: rebuiltPkg,
      fullTagCatalogue: view.tagCatalogue,
      visibleRevisionIds: view.visibleRevisionIds,
      targetRevisionsById: view.targetRevisionsById,
      visibleClaimKeys: view.visibleClaimKeys,
      protectedFieldsByRevisionId: view.protectedFieldsByRevisionId,
    });

    // 5. Compute rolling 60-minute auto-write quota (undoing a run does NOT refund quota) and build write plan.
    let remainingHourlyBudget = 0;
    if (autoWriteCfg.enabled) {
      const recentRuns = handle.repo.listConsolidationRuns(handle.projectNamespace, {
        sinceMs: nowMs - AUTO_RATE_WINDOW_MS,
      });
      let usedInWindow = 0;
      for (const r of recentRuns) {
        usedInWindow += countAutoWrittenInRunJson(r.writesJson);
      }
      remainingHourlyBudget = Math.max(0, autoWriteCfg.maxPerHour - usedInWindow);
    }

    const plan = planConsolidationWrites({
      runId,
      runSuffix,
      packageId: input.packageId,
      aiOutputHash,
      projectNamespace: handle.projectNamespace,
      grantId: handle.grant.grantId,
      grantGeneration: handle.grant.generation,
      nowMs,
      rawItemsById,
      verified,
      autoWrite: {
        enabled: autoWriteCfg.enabled,
        maxPerRun: autoWriteCfg.maxPerRun,
        remainingHourlyBudget,
      },
    });

    // 5b. Preflight size check BEFORE claiming anything (N6.2 §2).
    if (estimatePendingPlanPublishBytes(plan.events) > SUBMISSION_PREFLIGHT_MAX_BYTES) {
      return { status: "unavailable", reason: "submission_too_large" };
    }

    const pendingPlan: PendingConsolidationPlan = {
      coords: handle.coords,
      commitId: plan.commitId,
      settlePayloadDigest: plan.settlePayloadDigest,
      events: plan.events,
      newRevisions: plan.newRevisions,
      newLifecycles: plan.newLifecycles,
      newEvidenceEdges: plan.newEvidenceEdges,
      nowMs,
    };
    const pendingWritesJson = JSON.stringify({
      ...plan.writes,
      pendingPlan,
    });
    const guardRaw = openRawForPkg.map((item) => ({
      rawId: item.rawId,
      status: item.status,
    }));

    // 6. Phase 1 (claim first): atomically verify whole-package raw statuses, claim raw items, write links,
    //    and persist the run record with pendingPlan inside one immediate write transaction.
    let begun: ReturnType<typeof handle.repo.beginConsolidationRun>;
    try {
      begun = handle.repo.beginConsolidationRun({
        run: {
          runId: plan.runId,
          projectNamespace: handle.projectNamespace,
          inputPackageHash: input.packageId,
          aiOutputHash,
          verificationJson: plan.verificationJson,
          writesJson: pendingWritesJson,
          createdAt: nowMs,
          revertedAt: null,
        },
        links: plan.links,
        rawTransitions: plan.rawTransitions,
        guardRaw,
        nowMs,
      });
    } catch (err) {
      return {
        status: "unavailable",
        reason: err instanceof Error ? err.message : "begin_consolidation_run_failed",
      };
    }

    if (begun.status === "raw_changed") {
      return { status: "package_stale" };
    }
    if (begun.status === "already_recorded") {
      if (begun.run.revertedAt !== null) {
        return { status: "run_reverted" };
      }
      if (hasPendingConsolidationPlan(begun.run.writesJson)) {
        const completed = completePendingConsolidationRun(handle, begun.run);
        if (!completed.ok) {
          return completed.failure;
        }
        return {
          status: "ok",
          runId: begun.run.runId,
          replayed: false,
          results: completed.results,
          writes: completed.writes,
        };
      }
      if (hasAnyPendingPlanKey(begun.run.writesJson)) {
        return { status: "unavailable", reason: "corrupt_consolidation_run_record" };
      }
      const parsed = parseSavedRunOutput(begun.run.verificationJson, begun.run.writesJson);
      if (parsed === null) {
        return { status: "unavailable", reason: "corrupt_consolidation_run_record" };
      }
      return {
        status: "ok",
        runId: begun.run.runId,
        replayed: true,
        results: parsed.results,
        writes: parsed.writes,
      };
    }

    // 7. Phase 2 (publish second): single atomic idempotent kernel.settle commit for all new revisions.
    //    If publishing fails or throws, leave the run pending so retrying the same submission completes it cleanly (N6.3 §1).
    let pubFail: ConsolidationGateFailure | null;
    try {
      pubFail = publishPendingConsolidationPlan(handle, plan.runId, pendingPlan);
    } catch (err) {
      return {
        status: "unavailable",
        reason: err instanceof Error ? err.message : "publish_consolidation_plan_failed",
      };
    }
    if (pubFail !== null) {
      return pubFail;
    }

    // 8. Phase 3 (finalize last): strip pendingPlan from writes_json.
    //    If another caller already finalized this run (`not_pending`), accept only when sound and not reverted (N6.5 §1.1).
    try {
      const fin = handle.repo.finalizeConsolidationRun(
        handle.projectNamespace,
        plan.runId,
        plan.writesJson,
      );
      const finFail = checkFinalizeConsolidationResult(fin);
      if (finFail !== null) {
        return finFail;
      }
      return {
        status: "ok",
        runId: plan.runId,
        replayed: false,
        results: plan.results,
        writes: plan.writes,
      };
    } catch (err) {
      return {
        status: "unavailable",
        reason: err instanceof Error ? err.message : "finalize_consolidation_run_failed",
      };
    }
  } finally {
    handle.close();
  }
}
