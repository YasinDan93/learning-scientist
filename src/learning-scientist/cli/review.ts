// r11 N4 terminal review commands: review (read-only summary), review confirm, review reject,
// review correct, and review undo.
// Contract: docs/learning-scientist/product/r11-n4-spec.md (§4..§6, §11).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { canonicalJsonNfc, sha256Hex } from "../consolidation/raw-ledger.ts";
import { hasForbiddenControlOrMarker } from "../consolidation/verify.ts";
import { MEMORY_ENTRY_META_MARKER } from "../core/entry-taxonomy.ts";
import { createTrustedHostCapabilities } from "../host/trusted-intake.ts";
import { recoverPendingConsolidationRuns } from "../session/consolidation.ts";
import {
  trustedStorageRoot,
  withLearningStorage,
  workspaceProjectNamespace,
} from "../session/storage-locator.ts";
import {
  openAuthorizedWorkspaceKernelReadOnly,
  openWorkspaceKernel,
  type WorkspaceKernelHandle,
} from "../session/workspace-store.ts";
import type { NoteRevisionRecord } from "../store/types.ts";
import type { CliCommandOutput } from "./install.ts";
import {
  buildConfirmationPrompt,
  compareCodeUnit,
  escapeTerminalControls,
  formatJsonStdout,
  makeCliEventId,
  rejectResult,
  resolveStorageContext,
  runConfirmationGate,
  validateIdentifier,
  validatePrincipal,
  validateTags,
  validateTrimmedText,
  validateWorkspace,
  writeCliAuditRecord,
  type MemoryCommandBaseInput,
} from "./memory.ts";

export interface ReviewSummaryCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal?: string;
  readonly text: boolean;
}

export interface ReviewConfirmCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly id: string;
  readonly apply: boolean;
}

export interface ReviewRejectCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly id: string;
  readonly reason: string;
  readonly apply: boolean;
}

export type CorrectableField = "label" | "summary" | "conditions" | "detail" | "tags";

export interface ReviewCorrectCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly id: string;
  readonly field: string;
  readonly text: string;
  readonly reason: string;
  readonly apply: boolean;
}

export interface ReviewUndoCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly runId: string;
  readonly apply: boolean;
}

const CONSOLIDATION_SOURCE_REF_PREFIX = "consolidation-run://";
const MAX_AUTO_NOTES = 50;
const MAX_RECENT_RUNS = 10;
const CORRECTABLE_FIELDS = new Set<string>(["label", "summary", "conditions", "detail", "tags"]);

function stripEntryMetaMarker(detail: string): string {
  const idx = detail.indexOf(MEMORY_ENTRY_META_MARKER);
  return idx >= 0 ? detail.slice(0, idx) : detail;
}

function extractRunIdFromSourceRef(sourceRef: string): string | null {
  if (sourceRef.startsWith(CONSOLIDATION_SOURCE_REF_PREFIX)) {
    const rest = sourceRef.slice(CONSOLIDATION_SOURCE_REF_PREFIX.length).trim();
    return rest.length > 0 ? rest : null;
  }
  return null;
}

function parseRunWritesJson(writesJson: string): {
  readonly revisionIds: readonly string[];
  readonly rawIds: readonly string[];
} {
  try {
    const parsed = JSON.parse(writesJson) as {
      revisionIds?: unknown;
      rawTransitions?: unknown;
    };
    const revisionIds = Array.isArray(parsed?.revisionIds)
      ? parsed.revisionIds.filter((x): x is string => typeof x === "string")
      : [];
    const rawIds: string[] = [];
    if (Array.isArray(parsed?.rawTransitions)) {
      for (const item of parsed.rawTransitions) {
        if (
          typeof item === "object" &&
          item !== null &&
          typeof (item as { readonly rawId?: unknown }).rawId === "string"
        ) {
          rawIds.push((item as { readonly rawId: string }).rawId);
        }
      }
    }
    return { revisionIds, rawIds };
  } catch {
    return { revisionIds: [], rawIds: [] };
  }
}

function parseHeldRevisionIdsFromVerification(verificationJson: string): readonly string[] {
  try {
    const parsed = JSON.parse(verificationJson) as { results?: unknown };
    if (!Array.isArray(parsed?.results)) return [];
    const out: string[] = [];
    for (const entry of parsed.results) {
      if (
        typeof entry === "object" &&
        entry !== null &&
        (entry as { readonly verdict?: unknown }).verdict === "held" &&
        Array.isArray((entry as { readonly revisionIds?: unknown }).revisionIds)
      ) {
        for (const revId of (entry as { readonly revisionIds: unknown[] }).revisionIds) {
          if (typeof revId === "string") out.push(revId);
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

function checkReadOnlyWorkspaceAuthorization(
  realWs: string,
  principal: string | undefined,
  nowMs: number,
):
  | { readonly ok: true; readonly handle: WorkspaceKernelHandle }
  | { readonly ok: false; readonly error: string } {
  const opened = openAuthorizedWorkspaceKernelReadOnly(realWs, { nowMs });
  if (opened.status === "blank") {
    return { ok: false, error: "no_authorized_notebook" };
  }
  if (opened.status === "revoked") {
    if (principal !== undefined && opened.grantPrincipal !== principal) {
      return { ok: false, error: "principal_mismatch" };
    }
    return { ok: false, error: "grant_revoked" };
  }
  if (opened.status !== "ok") {
    return { ok: false, error: opened.reason };
  }
  const handle = opened.handle;
  const grantRec = handle.repo.getGrant(handle.grant.grantId);
  if (!grantRec) {
    handle.close();
    return { ok: false, error: "no_authorized_notebook" };
  }
  if (principal !== undefined && grantRec.principal !== principal) {
    handle.close();
    return { ok: false, error: "principal_mismatch" };
  }
  if (
    grantRec.state !== "active" ||
    grantRec.generation !== handle.grant.generation ||
    !handle.repo.isSourceGrantActive(grantRec.grantId, grantRec.generation, nowMs, {
      projectNamespace: handle.projectNamespace,
    })
  ) {
    handle.close();
    return { ok: false, error: "grant_revoked" };
  }
  return { ok: true, handle };
}

function isOpenActiveRevision(
  handle: WorkspaceKernelHandle,
  rev: NoteRevisionRecord | null,
  nowMs: number,
): rev is NoteRevisionRecord {
  if (!rev || rev.projectNamespace !== handle.projectNamespace) return false;
  const lc = handle.repo.getLifecycle(rev.revisionId);
  if (!lc || lc.retentionState !== "active" || lc.exposure === "archived") return false;
  if (rev.validity === "superseded") return false;
  if (handle.repo.isRevisionSuperseded(handle.projectNamespace, rev.revisionId)) return false;
  if (
    !handle.repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, {
      projectNamespace: handle.projectNamespace,
    })
  ) {
    return false;
  }
  return true;
}

function validateCorrectionFieldValue(
  field: CorrectableField,
  rawText: string,
):
  | { readonly ok: true; readonly correctedText: string; readonly parsedTags?: readonly string[] }
  | { readonly ok: false; readonly error: string } {
  if (typeof rawText !== "string") {
    return { ok: false, error: "text_invalid" };
  }
  if (field === "tags") {
    const tags = validateTags(rawText);
    if (tags === null || tags.length === 0) {
      return { ok: false, error: "tags_invalid" };
    }
    return { ok: true, correctedText: tags.join(","), parsedTags: tags };
  }
  const maxLen = field === "label" ? 120 : field === "detail" ? 4096 : 1000;
  const allowMultiline = field === "conditions" || field === "detail";
  if (
    rawText.length < 1 ||
    rawText.length > maxLen ||
    rawText.trim().length === 0 ||
    (!allowMultiline && rawText.trim() !== rawText) ||
    hasForbiddenControlOrMarker(rawText, allowMultiline)
  ) {
    return { ok: false, error: "text_invalid" };
  }
  return { ok: true, correctedText: rawText };
}

function formatReviewSummaryPlainText(summary: {
  readonly workspace: string;
  readonly autoNotes: readonly {
    readonly revisionId: string;
    readonly claimKey: string;
    readonly label: string;
    readonly runId: string | null;
    readonly createdAt: number;
  }[];
  readonly pendingUpdates: readonly {
    readonly revisionId: string;
    readonly conflictsWith: readonly string[];
    readonly runId: string | null;
  }[];
  readonly proposals: number;
  readonly rawPending: number;
  readonly pressure: { readonly rawPending: number; readonly dynamicBytes: number };
  readonly recentRuns: readonly {
    readonly runId: string;
    readonly createdAt: number;
    readonly written: number;
    readonly reverted: boolean;
  }[];
}): string {
  const lines: string[] = [];
  lines.push(`workspace: ${summary.workspace}`);
  lines.push(
    `counts: autoNotes=${summary.autoNotes.length} pendingUpdates=${summary.pendingUpdates.length} proposals=${summary.proposals} rawPending=${summary.rawPending} dynamicBytes=${summary.pressure.dynamicBytes}`,
  );
  if (summary.autoNotes.length > 0) {
    lines.push("autoNotes:");
    for (const n of summary.autoNotes) {
      lines.push(`  - ${n.revisionId} [${n.claimKey}] ${n.label} (run=${n.runId ?? "none"})`);
    }
  }
  if (summary.pendingUpdates.length > 0) {
    lines.push("pendingUpdates:");
    for (const u of summary.pendingUpdates) {
      lines.push(
        `  - ${u.revisionId} conflictsWith=${u.conflictsWith.join(",")} (run=${u.runId ?? "none"})`,
      );
    }
  }
  if (summary.recentRuns.length > 0) {
    lines.push("recentRuns:");
    for (const r of summary.recentRuns) {
      lines.push(
        `  - ${r.runId} written=${r.written} reverted=${r.reverted ? "true" : "false"} createdAt=${r.createdAt}`,
      );
    }
  }
  return escapeTerminalControls(`${lines.join("\n")}\n`);
}

// ---- §5 review (read-only summary) ------------------------------------------------------------

export function runReviewSummaryCommand(input: ReviewSummaryCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("review", "workspace_invalid");

  let principal: string | undefined;
  if (input.principal !== undefined) {
    const validated = validatePrincipal(input.principal);
    if (validated === null) return rejectResult("review", "principal_invalid");
    principal = validated;
  }

  const storageConfig = { root: lsHome, forbiddenRoots };
  return withLearningStorage(storageConfig, () => {
    const auth = checkReadOnlyWorkspaceAuthorization(realWs, principal, nowMs);
    if (!auth.ok) {
      return rejectResult("review", auth.error);
    }

    const handle = auth.handle;
    try {
      const ns = handle.projectNamespace;
      const allRuns = handle.repo.listConsolidationRuns(ns);
      const heldRunByRevId = new Map<string, string>();
      for (const run of allRuns) {
        if (run.revertedAt !== null) continue;
        for (const revId of parseHeldRevisionIdsFromVerification(run.verificationJson)) {
          if (!heldRunByRevId.has(revId)) {
            heldRunByRevId.set(revId, run.runId);
          }
        }
      }

      const activeIds = handle.repo.listActiveRevisionIds();
      const autoNotesRaw: {
        readonly revisionId: string;
        readonly claimKey: string;
        readonly label: string;
        readonly runId: string | null;
        readonly createdAt: number;
      }[] = [];
      const openHeldRevs: NoteRevisionRecord[] = [];
      let proposalsCount = 0;

      for (const revId of activeIds) {
        const rev = handle.repo.getRevision(revId);
        if (!isOpenActiveRevision(handle, rev, nowMs)) continue;

        if (rev.trustTier === "auto") {
          autoNotesRaw.push({
            revisionId: rev.revisionId,
            claimKey: rev.claimKey,
            label: rev.effectiveContent.label,
            runId: extractRunIdFromSourceRef(rev.provenance.sourceRef),
            createdAt: rev.createdAt,
          });
        } else if (rev.validity === "proposed") {
          if (heldRunByRevId.has(rev.revisionId)) {
            openHeldRevs.push(rev);
          } else {
            proposalsCount += 1;
          }
        }
      }

      autoNotesRaw.sort(
        (a, b) => b.createdAt - a.createdAt || compareCodeUnit(a.revisionId, b.revisionId),
      );
      const autoNotes = autoNotesRaw.slice(0, MAX_AUTO_NOTES);

      const linksBySource = handle.repo.listLinksBySourceRevisions(
        openHeldRevs.map((r) => r.revisionId),
      );
      openHeldRevs.sort(
        (a, b) => b.createdAt - a.createdAt || compareCodeUnit(a.revisionId, b.revisionId),
      );
      const pendingUpdates = openHeldRevs.map((rev) => {
        const links = linksBySource.get(rev.revisionId) ?? [];
        const conflictsSet = new Set<string>();
        for (const link of links) {
          if (link.kind === "conflicts_with") {
            conflictsSet.add(link.targetRevisionId);
          }
        }
        return {
          revisionId: rev.revisionId,
          conflictsWith: [...conflictsSet].sort(compareCodeUnit),
          runId:
            heldRunByRevId.get(rev.revisionId) ??
            extractRunIdFromSourceRef(rev.provenance.sourceRef),
        };
      });

      const rawPending = handle.repo.countOpenRawItems(ns);
      const consView = handle.kernel.readConsolidationView({
        coords: handle.coords,
        principal: handle.grant.principal,
        grantId: handle.grant.grantId,
        destination: handle.grant.destination,
        requiredPurposes: ["host_compose"],
        includeTagCatalogue: false,
        nowMs,
      });
      const dynamicBytes = consView.status === "ok" ? consView.dynamicBytes : 0;

      const recentRuns = allRuns.slice(0, MAX_RECENT_RUNS).map((r) => ({
        runId: r.runId,
        createdAt: r.createdAt,
        written: parseRunWritesJson(r.writesJson).revisionIds.length,
        reverted: r.revertedAt !== null,
      }));

      const payload = {
        action: "review" as const,
        status: "ok" as const,
        workspace: realWs,
        autoNotes,
        pendingUpdates,
        proposals: proposalsCount,
        rawPending,
        pressure: {
          rawPending,
          dynamicBytes,
        },
        recentRuns,
      };

      return {
        exitCode: 0,
        stdout: input.text ? formatReviewSummaryPlainText(payload) : formatJsonStdout(payload),
        stderr: "",
      };
    } finally {
      handle.close();
    }
  });
}

// ---- §5 review confirm ------------------------------------------------------------------------

export function runReviewConfirmCommand(input: ReviewConfirmCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("review.confirm", "workspace_invalid");

  const principal = validatePrincipal(input.principal);
  if (principal === null) return rejectResult("review.confirm", "principal_invalid");

  const id = validateIdentifier(input.id);
  if (id === null) return rejectResult("review.confirm", "id_invalid");

  const storageConfig = { root: lsHome, forbiddenRoots };
  const ns = workspaceProjectNamespace(realWs);
  const trustedRoot = trustedStorageRoot(storageConfig, realWs);

  return withLearningStorage(storageConfig, () => {
    const auth = checkReadOnlyWorkspaceAuthorization(realWs, principal, nowMs);
    if (!auth.ok) {
      return rejectResult("review.confirm", auth.error);
    }

    let targetRev: NoteRevisionRecord | null;
    try {
      const candidate = auth.handle.repo.getRevision(id);
      targetRev =
        isOpenActiveRevision(auth.handle, candidate, nowMs) && candidate.trustTier === "auto"
          ? candidate
          : null;
    } finally {
      auth.handle.close();
    }

    if (targetRev === null) {
      return rejectResult("review.confirm", "auto_note_not_open");
    }

    const plan = {
      action: "review.confirm" as const,
      applied: false,
      workspace: realWs,
      principal,
      targetRevisionId: targetRev.revisionId,
      claimKey: targetRev.claimKey,
      label: targetRev.effectiveContent.label,
      summary: targetRev.effectiveContent.summary,
    };

    if (!input.apply) {
      return { exitCode: 0, stdout: formatJsonStdout(plan), stderr: "" };
    }

    const prompt = buildConfirmationPrompt("review.confirm", [
      ["workspace", realWs],
      ["principal", principal],
      ["target", targetRev.revisionId],
      ["key", targetRev.claimKey],
      ["summary", targetRev.effectiveContent.summary],
    ]);
    const gate = runConfirmationGate({
      action: "review.confirm",
      env: input.env,
      confirm: input.confirm,
      prompt,
      trustedRoot,
      ns,
      nowMs,
      workspace: realWs,
      principal,
      claimKey: targetRev.claimKey,
      targetRevisionId: targetRev.revisionId,
    });
    if (!gate.ok) {
      return gate.output;
    }

    const ts = new Date(nowMs).toISOString();
    try {
      const caps = createTrustedHostCapabilities({
        workspace: realWs,
        authenticatedPrincipal: principal,
        now: () => nowMs,
      });
      const res = caps.userTurn.supersedeUserRule({
        eventId: makeCliEventId("review-confirm"),
        targetRevisionId: targetRev.revisionId,
        claimKey: targetRev.claimKey,
        label: targetRev.effectiveContent.label,
        summary: targetRev.effectiveContent.summary,
        conditions: targetRev.effectiveContent.conditions,
        detail: stripEntryMetaMarker(targetRev.effectiveContent.detail),
        tags: [...targetRev.effectiveContent.tags],
      });
      if (!res.accepted) {
        writeCliAuditRecord(trustedRoot, ns, {
          ts,
          action: "review.confirm",
          workspace: realWs,
          principal,
          outcome: "failed",
          claimKey: targetRev.claimKey,
          targetRevisionId: targetRev.revisionId,
          revisionId: null,
          agentMarkers: [],
        });
        return rejectResult("review.confirm", "write_rejected", { kernelReason: res.reason });
      }
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "review.confirm",
        workspace: realWs,
        principal,
        outcome: "applied",
        claimKey: targetRev.claimKey,
        targetRevisionId: targetRev.revisionId,
        revisionId: res.revisionId,
        agentMarkers: [],
      });
      return {
        exitCode: 0,
        stdout: formatJsonStdout({ ...plan, applied: true, revisionId: res.revisionId }),
        stderr: "",
      };
    } catch {
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "review.confirm",
        workspace: realWs,
        principal,
        outcome: "failed",
        claimKey: targetRev.claimKey,
        targetRevisionId: targetRev.revisionId,
        revisionId: null,
        agentMarkers: [],
      });
      return rejectResult("review.confirm", "write_failed");
    }
  });
}

// ---- §5 review reject -------------------------------------------------------------------------

export function runReviewRejectCommand(input: ReviewRejectCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("review.reject", "workspace_invalid");

  const principal = validatePrincipal(input.principal);
  if (principal === null) return rejectResult("review.reject", "principal_invalid");

  const id = validateIdentifier(input.id);
  if (id === null) return rejectResult("review.reject", "id_invalid");

  const reason = validateTrimmedText(input.reason, 500);
  if (reason === null) return rejectResult("review.reject", "reason_invalid");

  const storageConfig = { root: lsHome, forbiddenRoots };
  const ns = workspaceProjectNamespace(realWs);
  const trustedRoot = trustedStorageRoot(storageConfig, realWs);

  return withLearningStorage(storageConfig, () => {
    const auth = checkReadOnlyWorkspaceAuthorization(realWs, principal, nowMs);
    if (!auth.ok) {
      return rejectResult("review.reject", auth.error);
    }

    let targetRev: NoteRevisionRecord | null;
    try {
      const candidate = auth.handle.repo.getRevision(id);
      targetRev =
        isOpenActiveRevision(auth.handle, candidate, nowMs) &&
        (candidate.trustTier === "auto" || candidate.validity === "proposed")
          ? candidate
          : null;
    } finally {
      auth.handle.close();
    }

    if (targetRev === null) {
      return rejectResult("review.reject", "target_not_open");
    }

    const plan = {
      action: "review.reject" as const,
      applied: false,
      workspace: realWs,
      principal,
      targetRevisionId: targetRev.revisionId,
      claimKey: targetRev.claimKey,
      reason,
    };

    if (!input.apply) {
      return { exitCode: 0, stdout: formatJsonStdout(plan), stderr: "" };
    }

    const prompt = buildConfirmationPrompt("review.reject", [
      ["workspace", realWs],
      ["principal", principal],
      ["target", targetRev.revisionId],
      ["key", targetRev.claimKey],
      ["reason", reason],
    ]);
    const gate = runConfirmationGate({
      action: "review.reject",
      env: input.env,
      confirm: input.confirm,
      prompt,
      trustedRoot,
      ns,
      nowMs,
      workspace: realWs,
      principal,
      claimKey: targetRev.claimKey,
      targetRevisionId: targetRev.revisionId,
    });
    if (!gate.ok) {
      return gate.output;
    }

    const ts = new Date(nowMs).toISOString();
    try {
      const caps = createTrustedHostCapabilities({
        workspace: realWs,
        authenticatedPrincipal: principal,
        now: () => nowMs,
      });
      const res = caps.userTurn.rejectProposal({
        eventId: makeCliEventId("review-reject"),
        targetProposalRevisionId: targetRev.revisionId,
        rejectedReason: reason,
      });
      if (!res.accepted) {
        writeCliAuditRecord(trustedRoot, ns, {
          ts,
          action: "review.reject",
          workspace: realWs,
          principal,
          outcome: "failed",
          claimKey: targetRev.claimKey,
          targetRevisionId: targetRev.revisionId,
          revisionId: null,
          agentMarkers: [],
        });
        return rejectResult("review.reject", "write_rejected", { kernelReason: res.reason });
      }
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "review.reject",
        workspace: realWs,
        principal,
        outcome: "applied",
        claimKey: targetRev.claimKey,
        targetRevisionId: targetRev.revisionId,
        revisionId: res.revisionId,
        agentMarkers: [],
      });
      return {
        exitCode: 0,
        stdout: formatJsonStdout({ ...plan, applied: true, revisionId: res.revisionId }),
        stderr: "",
      };
    } catch {
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "review.reject",
        workspace: realWs,
        principal,
        outcome: "failed",
        claimKey: targetRev.claimKey,
        targetRevisionId: targetRev.revisionId,
        revisionId: null,
        agentMarkers: [],
      });
      return rejectResult("review.reject", "write_failed");
    }
  });
}

// ---- §4 review correct ------------------------------------------------------------------------

export function runReviewCorrectCommand(input: ReviewCorrectCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("review.correct", "workspace_invalid");

  const principal = validatePrincipal(input.principal);
  if (principal === null) return rejectResult("review.correct", "principal_invalid");

  const id = validateIdentifier(input.id);
  if (id === null) return rejectResult("review.correct", "id_invalid");

  if (!CORRECTABLE_FIELDS.has(input.field)) {
    return rejectResult("review.correct", "field_invalid");
  }
  const field = input.field as CorrectableField;

  const reason = validateTrimmedText(input.reason, 500);
  if (reason === null) return rejectResult("review.correct", "reason_invalid");

  const valueCheck = validateCorrectionFieldValue(field, input.text);
  if (!valueCheck.ok) {
    return rejectResult("review.correct", valueCheck.error);
  }
  const correctedText = valueCheck.correctedText;

  const storageConfig = { root: lsHome, forbiddenRoots };
  const ns = workspaceProjectNamespace(realWs);
  const trustedRoot = trustedStorageRoot(storageConfig, realWs);

  return withLearningStorage(storageConfig, () => {
    const auth = checkReadOnlyWorkspaceAuthorization(realWs, principal, nowMs);
    if (!auth.ok) {
      return rejectResult("review.correct", auth.error);
    }

    let targetRev: NoteRevisionRecord | null;
    try {
      const candidate = auth.handle.repo.getRevision(id);
      targetRev = isOpenActiveRevision(auth.handle, candidate, nowMs) ? candidate : null;
    } finally {
      auth.handle.close();
    }

    if (targetRev === null) {
      return rejectResult("review.correct", "target_not_open");
    }

    const cleanDetail = stripEntryMetaMarker(targetRev.effectiveContent.detail);
    let originalText: string;
    switch (field) {
      case "label":
        originalText = targetRev.effectiveContent.label;
        break;
      case "summary":
        originalText = targetRev.effectiveContent.summary;
        break;
      case "conditions":
        originalText = targetRev.effectiveContent.conditions;
        break;
      case "detail":
        originalText = cleanDetail;
        break;
      case "tags":
        originalText = targetRev.effectiveContent.tags.join(",");
        break;
    }

    const nextLabel = field === "label" ? correctedText : targetRev.effectiveContent.label;
    const nextSummary = field === "summary" ? correctedText : targetRev.effectiveContent.summary;
    const nextConditions =
      field === "conditions" ? correctedText : targetRev.effectiveContent.conditions;
    const nextDetail = field === "detail" ? correctedText : cleanDetail;
    const nextTags: readonly string[] =
      field === "tags" ? (valueCheck.parsedTags ?? []) : [...targetRev.effectiveContent.tags];

    const seedHash = sha256Hex(
      canonicalJsonNfc({
        projectNamespace: ns,
        targetRevisionId: targetRev.revisionId,
        field,
        correctedText,
        reason,
        principal,
      }),
    );
    const deterministicRevId = `rev-corr-${seedHash.slice(0, 24)}`;
    const correctionId = `corr-${seedHash.slice(0, 24)}`;
    const eventId = `cli-review-correct-${seedHash.slice(0, 24)}`;
    const commitId = `commit-corr-${seedHash.slice(0, 24)}`;

    const plan = {
      action: "review.correct" as const,
      applied: false,
      workspace: realWs,
      principal,
      targetRevisionId: targetRev.revisionId,
      claimKey: targetRev.claimKey,
      field,
      originalText,
      correctedText,
      reason,
      plannedRevisionId: deterministicRevId,
    };

    if (!input.apply) {
      return { exitCode: 0, stdout: formatJsonStdout(plan), stderr: "" };
    }

    const prompt = buildConfirmationPrompt("review.correct", [
      ["workspace", realWs],
      ["principal", principal],
      ["target", targetRev.revisionId],
      ["key", targetRev.claimKey],
      ["field", field],
      ["corrected", correctedText],
      ["reason", reason],
    ]);
    const gate = runConfirmationGate({
      action: "review.correct",
      env: input.env,
      confirm: input.confirm,
      prompt,
      trustedRoot,
      ns,
      nowMs,
      workspace: realWs,
      principal,
      claimKey: targetRev.claimKey,
      targetRevisionId: targetRev.revisionId,
    });
    if (!gate.ok) {
      return gate.output;
    }

    const ts = new Date(nowMs).toISOString();
    try {
      // §11: Write the deterministic protected correction record first, then publish the superseding confirmed revision.
      const rw = openWorkspaceKernel(realWs, {
        principal,
        requireExistingGrant: true,
      });
      try {
        rw.repo.recordCorrection({
          correctionId,
          revisionId: deterministicRevId,
          field,
          originalText,
          correctedText,
          reason,
          correctedBy: principal,
          correctedAt: nowMs,
          protected: true,
        });
      } finally {
        rw.close();
      }

      const caps = createTrustedHostCapabilities({
        workspace: realWs,
        authenticatedPrincipal: principal,
        now: () => nowMs,
      });
      const res = caps.userTurn.supersedeUserRule({
        eventId,
        targetRevisionId: targetRev.revisionId,
        claimKey: targetRev.claimKey,
        label: nextLabel,
        summary: nextSummary,
        conditions: nextConditions,
        detail: nextDetail,
        tags: nextTags,
        revisionId: deterministicRevId,
        commitId,
      });
      if (!res.accepted) {
        writeCliAuditRecord(trustedRoot, ns, {
          ts,
          action: "review.correct",
          workspace: realWs,
          principal,
          outcome: "failed",
          claimKey: targetRev.claimKey,
          targetRevisionId: targetRev.revisionId,
          revisionId: null,
          agentMarkers: [],
        });
        return rejectResult("review.correct", "write_rejected", { kernelReason: res.reason });
      }
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "review.correct",
        workspace: realWs,
        principal,
        outcome: "applied",
        claimKey: targetRev.claimKey,
        targetRevisionId: targetRev.revisionId,
        revisionId: res.revisionId,
        agentMarkers: [],
      });
      return {
        exitCode: 0,
        stdout: formatJsonStdout({
          ...plan,
          applied: true,
          revisionId: res.revisionId,
          correctionId,
        }),
        stderr: "",
      };
    } catch {
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "review.correct",
        workspace: realWs,
        principal,
        outcome: "failed",
        claimKey: targetRev.claimKey,
        targetRevisionId: targetRev.revisionId,
        revisionId: null,
        agentMarkers: [],
      });
      return rejectResult("review.correct", "write_failed");
    }
  });
}

// ---- §6 review undo ---------------------------------------------------------------------------

function inspectUndoTargets(
  handle: WorkspaceKernelHandle,
  ns: string,
  runId: string,
): {
  readonly runFound: boolean;
  readonly alreadyRevertedAt: number | null;
  readonly retire: string[];
  readonly kept: { readonly revisionId: string; readonly reason: string }[];
  readonly restoreRawIds: string[];
} {
  const retire: string[] = [];
  const kept: { readonly revisionId: string; readonly reason: string }[] = [];
  let restoreRawIds: string[] = [];
  const run = handle.repo.getConsolidationRun(ns, runId);
  if (run === null) {
    return { runFound: false, alreadyRevertedAt: null, retire, kept, restoreRawIds };
  }
  if (run.revertedAt !== null) {
    return { runFound: true, alreadyRevertedAt: run.revertedAt, retire, kept, restoreRawIds };
  }
  const parsedWrites = parseRunWritesJson(run.writesJson);
  restoreRawIds = [...new Set(parsedWrites.rawIds)].sort(compareCodeUnit);
  for (const revId of parsedWrites.revisionIds) {
    const rev = handle.repo.getRevision(revId);
    const lc = handle.repo.getLifecycle(revId);
    if (!rev || !lc || rev.projectNamespace !== ns) {
      continue;
    }
    const superseders = handle.repo.listSupersedingRevisions(ns, revId);
    if (superseders.length > 0) {
      const userTookOver = superseders.some(
        (s) => s.trustTier === "confirmed" && s.validity !== "superseded",
      );
      if (userTookOver) {
        kept.push({ revisionId: revId, reason: "user_owned" });
      }
      continue;
    }
    if (lc.retentionState !== "active" || lc.exposure === "archived") {
      continue;
    }
    if (rev.trustTier === "confirmed") {
      kept.push({ revisionId: revId, reason: "user_owned" });
    } else if (rev.trustTier === "auto" || rev.trustTier === "proposal") {
      retire.push(revId);
    }
  }
  retire.sort(compareCodeUnit);
  kept.sort((a, b) => compareCodeUnit(a.revisionId, b.revisionId));
  return { runFound: true, alreadyRevertedAt: null, retire, kept, restoreRawIds };
}

export function runReviewUndoCommand(input: ReviewUndoCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("review.undo", "workspace_invalid");

  const principal = validatePrincipal(input.principal);
  if (principal === null) return rejectResult("review.undo", "principal_invalid");

  const runId = validateIdentifier(input.runId);
  if (runId === null) return rejectResult("review.undo", "run_invalid");

  const storageConfig = { root: lsHome, forbiddenRoots };
  const ns = workspaceProjectNamespace(realWs);
  const trustedRoot = trustedStorageRoot(storageConfig, realWs);

  return withLearningStorage(storageConfig, () => {
    const auth = checkReadOnlyWorkspaceAuthorization(realWs, principal, nowMs);
    if (!auth.ok) {
      return rejectResult("review.undo", auth.error);
    }

    let initialTargets: ReturnType<typeof inspectUndoTargets>;
    try {
      initialTargets = inspectUndoTargets(auth.handle, ns, runId);
    } finally {
      auth.handle.close();
    }

    if (!initialTargets.runFound) {
      return rejectResult("review.undo", "run_not_found");
    }

    if (initialTargets.alreadyRevertedAt !== null) {
      return {
        exitCode: 0,
        stdout: formatJsonStdout({
          action: "review.undo",
          status: "already_reverted",
          applied: false,
          workspace: realWs,
          principal,
          runId,
          revertedAt: initialTargets.alreadyRevertedAt,
          retire: [],
          kept: [],
        }),
        stderr: "",
      };
    }

    const plan = {
      action: "review.undo" as const,
      status: "planned" as const,
      applied: false,
      workspace: realWs,
      principal,
      runId,
      retire: initialTargets.retire,
      kept: initialTargets.kept,
      restoreRawIds: initialTargets.restoreRawIds,
    };

    if (!input.apply) {
      return { exitCode: 0, stdout: formatJsonStdout(plan), stderr: "" };
    }

    const prompt = buildConfirmationPrompt("review.undo", [
      ["workspace", realWs],
      ["principal", principal],
      ["run", runId],
      ["retireCount", initialTargets.retire.length],
      ["keptCount", initialTargets.kept.length],
      ["restoreRawCount", initialTargets.restoreRawIds.length],
    ]);
    const gate = runConfirmationGate({
      action: "review.undo",
      env: input.env,
      confirm: input.confirm,
      prompt,
      trustedRoot,
      ns,
      nowMs,
      workspace: realWs,
      principal,
      claimKey: null,
      targetRevisionId: runId,
    });
    if (!gate.ok) {
      return gate.output;
    }

    const ts = new Date(nowMs).toISOString();
    try {
      // Step 0 (N6 / N6.3 §1): Recover interrupted runs before undoing; if the target run
      // could not be recovered, proceed with ordinary undo (unpublished planned revisions
      // are skipped, published revisions are retired, and unowned raw items are restored).
      let targets: ReturnType<typeof inspectUndoTargets>;
      const recoverHandle = openWorkspaceKernel(realWs, {
        principal,
        requireExistingGrant: true,
      });
      try {
        recoverPendingConsolidationRuns(recoverHandle);
        targets = inspectUndoTargets(recoverHandle, ns, runId);
      } finally {
        recoverHandle.close();
      }

      if (!targets.runFound) {
        return rejectResult("review.undo", "run_not_found");
      }
      if (targets.alreadyRevertedAt !== null) {
        return {
          exitCode: 0,
          stdout: formatJsonStdout({
            action: "review.undo",
            status: "already_reverted",
            applied: false,
            workspace: realWs,
            principal,
            runId,
            revertedAt: targets.alreadyRevertedAt,
            retire: [],
            kept: [],
          }),
          stderr: "",
        };
      }

      const caps = createTrustedHostCapabilities({
        workspace: realWs,
        authenticatedPrincipal: principal,
        now: () => nowMs,
      });

      // Step 1: Retire all open auto/proposal revisions from this run via rejectProposal.
      for (const revId of targets.retire) {
        const undoEventId = `cli-undo-${sha256Hex(canonicalJsonNfc({ runId, revId })).slice(0, 24)}`;
        const res = caps.userTurn.rejectProposal({
          eventId: undoEventId,
          targetProposalRevisionId: revId,
          rejectedReason: `Undo consolidation run ${runId}`,
        });
        if (!res.accepted) {
          writeCliAuditRecord(trustedRoot, ns, {
            ts,
            action: "review.undo",
            workspace: realWs,
            principal,
            outcome: "failed",
            claimKey: null,
            targetRevisionId: revId,
            revisionId: null,
            agentMarkers: [],
          });
          return rejectResult("review.undo", "write_rejected", {
            targetRevisionId: revId,
            kernelReason: res.reason,
          });
        }
      }

      // Step 2 (last): Restore raw items and mark consolidation_runs.reverted_at atomically.
      const rw = openWorkspaceKernel(realWs, {
        principal,
        requireExistingGrant: true,
      });
      let restoredRawIds: readonly string[] = [];
      let finalStatus: "reverted" | "already_reverted" = "reverted";
      try {
        const markRes = rw.repo.markConsolidationRunReverted({
          projectNamespace: ns,
          runId,
          revertedAt: nowMs,
          restoreRawIds: targets.restoreRawIds,
          nowMs,
        });
        if (markRes.status === "not_found") {
          return rejectResult("review.undo", "run_not_found");
        }
        if (markRes.status === "already_reverted") {
          finalStatus = "already_reverted";
        }
        restoredRawIds = markRes.restoredRawIds;
      } finally {
        rw.close();
      }

      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "review.undo",
        workspace: realWs,
        principal,
        outcome: "applied",
        claimKey: null,
        targetRevisionId: runId,
        revisionId: null,
        agentMarkers: [],
      });

      return {
        exitCode: 0,
        stdout: formatJsonStdout({
          ...plan,
          retire: targets.retire,
          kept: targets.kept,
          restoreRawIds: targets.restoreRawIds,
          status: finalStatus,
          applied: finalStatus === "reverted",
          revertedAt: nowMs,
          restoredRawIds,
        }),
        stderr: "",
      };
    } catch {
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "review.undo",
        workspace: realWs,
        principal,
        outcome: "failed",
        claimKey: null,
        targetRevisionId: runId,
        revisionId: null,
        agentMarkers: [],
      });
      return rejectResult("review.undo", "write_failed");
    }
  });
}
