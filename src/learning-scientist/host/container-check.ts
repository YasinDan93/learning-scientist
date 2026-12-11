// r11 A trusted container check receipt minting and rolling trim (Spec §3 T-1..T-6).
// MUST ONLY be imported by host/trusted-intake.ts.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex sites. Zero domain vocabulary.

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ScopedExecutionReceipt } from "../core/proof-tiers.ts";
import {
  CONTAINER_TIMEOUT_MAX_MS, CONTAINER_TIMEOUT_MIN_MS, dockerCliExecutor,
  isPinnedImageRef, isValidCheckArgv, isValidCheckId, runContainerCheck,
  type ContainerProcessExecutor,
} from "../sandbox/container-runner.ts";
import { loadM2Sidecar, mutateM2SidecarLocked, SidecarLockTimeoutError, type SidecarLockOptions } from "../session/sidecar.ts";
import { resolveLearningStorage } from "../session/storage-locator.ts";
import type { PersistedContainerReceipt, PersistedM2SidecarState } from "../session/types.ts";
import { openAuthorizedWorkspaceKernelReadOnly, openWorkspaceKernel } from "../session/workspace-store.ts";
import type { WorkspaceObservation } from "../store/types.ts";

export const MAX_CONTAINER_RECEIPTS_PER_NAMESPACE = 500;
const MAX_EVENT_ID_BYTES = 256;
const LEGACY_STORE_SUBDIR = ".learning-scientist";
const FORBIDDEN_CALLER_KEYS = [
  "exitCode", "outputExcerpt", "receiptId", "authority", "channel",
  "proofTier", "verdict", "principal", "claimedPrincipal", "trustedDecision",
] as const;

export interface ContainerCheckSpec {
  readonly checkId: string; readonly image: string; readonly argv: readonly string[]; readonly timeoutMs: number;
}
export interface RunContainerCheckBinding {
  readonly workspace: string; readonly authenticatedPrincipal: string;
  readonly expectedGrantId?: string; readonly expectedGrantGeneration?: number;
  readonly workspaceObservation?: WorkspaceObservation; readonly now: () => number;
}
export interface RunContainerCheckInput {
  readonly eventId: string; readonly check: ContainerCheckSpec;
  readonly executor?: ContainerProcessExecutor; readonly lockOptions?: SidecarLockOptions;
}
export interface RunContainerCheckResult {
  readonly accepted: boolean; readonly reason: string; readonly receiptId: string | null;
  readonly exitCode: number | null; readonly outputExcerpt: string;
  readonly truncated: boolean; readonly durationMs: number | null;
}
export type PlanTrimResult =
  | { readonly ok: true; readonly trimIds: readonly string[] }
  | { readonly ok: false; readonly reason: "container_receipt_quota_exceeded" };

const failRun = (reason: string): RunContainerCheckResult => ({
  accepted: false, reason, receiptId: null, exitCode: null, outputExcerpt: "", truncated: false, durationMs: null,
});
const compareCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

function isEqualOrWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  return rel === "" || (!isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

function canonicalizePath(rawPath: string, depth = 0): string | null {
  if (depth > 20 || rawPath.length === 0) return null;
  const resolved = resolve(rawPath);
  if (existsSync(resolved)) {
    try { return realpathSync(resolved); } catch { return null; }
  }
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    if (existsSync(cursor)) {
      try { const base = realpathSync(cursor); return tail.length > 0 ? join(base, ...tail) : base; } catch { return null; }
    }
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        const expanded = resolve(dirname(cursor), readlinkSync(cursor));
        return canonicalizePath(tail.length > 0 ? join(expanded, ...tail) : expanded, depth + 1);
      }
    } catch { /* missing entry */ }
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
}

function collectReferencedReceiptIds(state: PersistedM2SidecarState, candidates: ReadonlySet<string>): Set<string> {
  const referenced = new Set<string>();
  const visited = new Set<object>();
  const stack: unknown[] = [];
  for (const [k, v] of Object.entries(state as unknown as Record<string, unknown>)) {
    if (k !== "executionReceipts" && k !== "containerReceipts") stack.push(v);
  }
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur === "string") {
      if (candidates.has(cur)) referenced.add(cur);
    } else if (cur !== null && typeof cur === "object") {
      if (visited.has(cur)) continue;
      visited.add(cur);
      if (Array.isArray(cur)) {
        for (let i = 0; i < cur.length; i += 1) stack.push(cur[i]);
      } else {
        for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
          if (candidates.has(k)) referenced.add(k);
          stack.push(v);
        }
      }
    }
  }
  return referenced;
}

export function planTrim(state: PersistedM2SidecarState, projectNamespace: string): PlanTrimResult {
  const nsIds: string[] = [];
  for (const [rid, prov] of Object.entries(state.containerReceipts ?? {})) {
    if (prov && prov.projectNamespace === projectNamespace) nsIds.push(rid);
  }
  if (nsIds.length < MAX_CONTAINER_RECEIPTS_PER_NAMESPACE) return { ok: true, trimIds: [] };
  const needToTrim = nsIds.length - MAX_CONTAINER_RECEIPTS_PER_NAMESPACE + 1;
  const referenced = collectReferencedReceiptIds(state, new Set(nsIds));
  const observedAtById = new Map<string, number>();
  for (const r of state.executionReceipts ?? []) {
    observedAtById.set(r.receiptId, typeof r.observedAt === "number" && Number.isFinite(r.observedAt) ? r.observedAt : 0);
  }
  const trimmable = nsIds.filter((rid) => !referenced.has(rid));
  trimmable.sort((a, b) => {
    const diff = (observedAtById.get(a) ?? 0) - (observedAtById.get(b) ?? 0);
    return diff !== 0 ? diff : compareCodeUnit(a, b);
  });
  return trimmable.length < needToTrim
    ? { ok: false, reason: "container_receipt_quota_exceeded" }
    : { ok: true, trimIds: trimmable.slice(0, needToTrim) };
}

function isValidCheckSpec(raw: unknown): raw is ContainerCheckSpec {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const c = raw as Record<string, unknown>;
  const t = c["timeoutMs"];
  return (
    isValidCheckId(c["checkId"]) && isPinnedImageRef(c["image"]) && isValidCheckArgv(c["argv"]) &&
    typeof t === "number" && Number.isInteger(t) && t >= CONTAINER_TIMEOUT_MIN_MS && t <= CONTAINER_TIMEOUT_MAX_MS
  );
}

function hasDuplicateReceipt(state: PersistedM2SidecarState, eventId: string, receiptId: string): boolean {
  return (
    (state.executionReceipts ?? []).some((r) => r.eventId === eventId || r.receiptId === receiptId) ||
    Object.prototype.hasOwnProperty.call(state.containerReceipts ?? {}, receiptId)
  );
}

export function executeRunContainerCheck(
  binding: RunContainerCheckBinding,
  req: RunContainerCheckInput,
): RunContainerCheckResult {
  if (typeof req !== "object" || req === null || Array.isArray(req)) return failRun("invalid_check");
  const rec = req as unknown as Record<string, unknown>;
  for (const key of FORBIDDEN_CALLER_KEYS) {
    if (rec[key] !== undefined) return failRun(`caller_cannot_assert_${key}`);
  }
  const rawEventId = rec["eventId"];
  if (typeof rawEventId !== "string" || hasControlChar(rawEventId)) return failRun("invalid_check");
  const eventId = rawEventId.trim();
  if (eventId.length === 0 || Buffer.byteLength(eventId, "utf8") > MAX_EVENT_ID_BYTES) return failRun("invalid_check");
  if (!isValidCheckSpec(rec["check"])) return failRun("invalid_check");
  if (rec["executor"] !== undefined && typeof rec["executor"] !== "function") return failRun("invalid_check");

  const check = rec["check"];
  const executor: ContainerProcessExecutor = (rec["executor"] as ContainerProcessExecutor | undefined) ?? dockerCliExecutor;
  const expectedPrincipal = binding.authenticatedPrincipal.trim();
  const nowMs = binding.now();

  // T-2.1: Read-only probe first so blank workspaces are never provisioned.
  const probe = openAuthorizedWorkspaceKernelReadOnly(binding.workspace, { observation: binding.workspaceObservation, nowMs });
  if (probe.status === "blank") return failRun("no_authorized_notebook");
  if (probe.status === "unavailable") return failRun("workspace_unavailable");
  if (probe.status === "revoked") {
    return failRun(probe.grantPrincipal !== expectedPrincipal ? "principal_mismatch" : "grant_revoked");
  }
  probe.handle.close();

  let handle: ReturnType<typeof openWorkspaceKernel>;
  try {
    handle = openWorkspaceKernel(binding.workspace, {
      principal: expectedPrincipal, observation: binding.workspaceObservation, requireExistingGrant: true,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("grant_missing")) return failRun("no_authorized_notebook");
    if (msg.includes("grant_revoked") || msg.includes("grant_expired")) return failRun("grant_revoked");
    return failRun("workspace_unavailable");
  }

  let projectNamespace: string;
  let taskStreamId: string;
  let grantId: string;
  let grantGeneration: number;
  try {
    const effectiveGrantId = binding.expectedGrantId ?? handle.grant.grantId;
    const effectiveGen = binding.expectedGrantGeneration ?? handle.grant.generation;
    const grantRec = handle.repo.getGrant(effectiveGrantId);
    if (!grantRec) return failRun("grant_revoked");
    if (grantRec.principal !== expectedPrincipal) return failRun("principal_mismatch");
    if (
      grantRec.state !== "active" || grantRec.generation !== effectiveGen ||
      !handle.repo.isSourceGrantActive(effectiveGrantId, effectiveGen, nowMs, { projectNamespace: handle.projectNamespace })
    ) {
      return failRun("grant_revoked");
    }
    projectNamespace = handle.projectNamespace;
    taskStreamId = handle.coords.taskStreamId;
    grantId = grantRec.grantId;
    grantGeneration = grantRec.generation;
  } finally {
    handle.close();
  }

  // T-2.2: Mount safety and in-workspace memory-store overlay check.
  let wsReal: string;
  try {
    wsReal = realpathSync(resolve(binding.workspace));
    if (!statSync(wsReal).isDirectory()) return failRun("workspace_not_mountable");
  } catch { return failRun("workspace_not_mountable"); }
  const homeCandidates: string[] = [];
  for (const envName of ["HOME", "USERPROFILE"] as const) {
    const val = process.env[envName];
    if (typeof val === "string" && val.length > 0) homeCandidates.push(val);
  }
  try {
    const detectedHome = homedir();
    if (typeof detectedHome === "string" && detectedHome.length > 0) homeCandidates.push(detectedHome);
  } catch {
    // homedir() may fail if user profile env vars are absent
  }
  const homeInsideWorkspace = homeCandidates.some((candidate) => {
    const candidateReal = canonicalizePath(candidate);
    return candidateReal !== null && isEqualOrWithin(candidateReal, wsReal);
  });
  if (
    dirname(wsReal) === wsReal || wsReal.includes(",") || hasControlChar(wsReal) ||
    homeInsideWorkspace
  ) {
    return failRun("workspace_not_mountable");
  }

  const hiddenSubdirs: string[] = [];
  const legacyPath = join(wsReal, LEGACY_STORE_SUBDIR);
  try {
    const st = lstatSync(legacyPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return failRun("workspace_not_mountable");
    hiddenSubdirs.push(LEGACY_STORE_SUBDIR);
  } catch (err: unknown) {
    if ((err as { readonly code?: unknown } | null)?.code !== "ENOENT") return failRun("workspace_not_mountable");
  }

  const storage = resolveLearningStorage(binding.workspace);
  if (storage.mode === "unavailable") return failRun("workspace_unavailable");
  const storageReal = canonicalizePath(storage.dir);
  if (storageReal === null) return failRun("workspace_unavailable");
  if (isEqualOrWithin(storageReal, wsReal) && storageReal !== legacyPath) return failRun("storage_inside_workspace");

  // T-2.3 & T-2.4: Pre-execution duplicate event and quota checks.
  const receiptId = `receipt-${eventId}`;
  const preSidecar = loadM2Sidecar(binding.workspace);
  if (hasDuplicateReceipt(preSidecar, eventId, receiptId)) return failRun("duplicate_receipt_event_id");
  const preTrim = planTrim(preSidecar, projectNamespace);
  if (!preTrim.ok) return failRun(preTrim.reason);

  // T-3: Execute container check and mint inside a single sidecar lock.
  const containerName = `ls-check-${randomBytes(8).toString("hex")}`;
  const outcome = runContainerCheck(
    {
      image: check.image, workspaceHostPath: wsReal, argv: [...check.argv],
      timeoutMs: check.timeoutMs, containerName,
      ...(hiddenSubdirs.length > 0 ? { hiddenSubdirs } : {}),
    },
    executor,
  );
  if (!outcome.ok) return failRun(outcome.reason);

  try {
    return mutateM2SidecarLocked<RunContainerCheckResult>(
      binding.workspace,
      (current) => {
        if (hasDuplicateReceipt(current, eventId, receiptId)) {
          return { nextState: null, result: failRun("duplicate_receipt_event_id") };
        }
        const trim = planTrim(current, projectNamespace);
        if (!trim.ok) return { nextState: null, result: failRun(trim.reason) };

        const trimSet = new Set(trim.trimIds);
        const existingReceipts = current.executionReceipts ?? [];
        const nextExecutionReceipts: ScopedExecutionReceipt[] =
          trimSet.size > 0 ? existingReceipts.filter((r) => !trimSet.has(r.receiptId)) : [...existingReceipts];
        const nextContainerReceipts: Record<string, PersistedContainerReceipt> = {};
        for (const [k, v] of Object.entries(current.containerReceipts ?? {})) {
          if (!trimSet.has(k)) nextContainerReceipts[k] = v;
        }
        nextExecutionReceipts.push({
          receiptId, eventId, command: check.argv.join(" "), exitCode: outcome.exitCode,
          outputExcerpt: outcome.outputExcerpt, observedAt: binding.now(),
          projectNamespace, taskStreamId, grantId, grantGeneration, mintedByChannel: "tool_execution",
        });
        nextContainerReceipts[receiptId] = {
          executor: "container", projectNamespace, checkId: check.checkId,
          image: check.image, argv: [...check.argv], durationMs: outcome.durationMs, truncated: outcome.truncated,
        };
        return {
          nextState: { ...current, executionReceipts: nextExecutionReceipts, containerReceipts: nextContainerReceipts },
          result: {
            accepted: true, reason: "minted", receiptId, exitCode: outcome.exitCode,
            outputExcerpt: outcome.outputExcerpt, truncated: outcome.truncated, durationMs: outcome.durationMs,
          },
        };
      },
      req.lockOptions,
    );
  } catch (err: unknown) {
    if (err instanceof SidecarLockTimeoutError) return failRun(err.code);
    throw err;
  }
}
