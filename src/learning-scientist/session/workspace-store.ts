import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  RESTATEMENT_TEXT_RE,
  type ExtractedLinearRate,
} from "../extraction/legacy-rate-extractor.ts";
import { CodexHostAdapter } from "../host/codex/codex-adapter.ts";
import { ScientistKernel } from "../kernel.ts";
import { LocalNoteManager } from "../management/local-manager.ts";
import {
  openSqliteDatabase,
  walFramesWithoutIndex,
  type SqliteDatabaseLike,
} from "../store/sqlite-compat.ts";
import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  OLDEST_MIGRATABLE_SQLITE_SCHEMA_VERSION,
  SqliteScientistRepository,
} from "../store/sqlite-repository.ts";
import type {
  GrantRecord,
  NoteRevisionRecord,
  WorkspaceCoordinates,
  WorkspaceObservation,
} from "../store/types.ts";
import { learningDir, managementPath, workspaceProjectNamespace } from "./sidecar.ts";
import { resolveLearningStorage } from "./storage-locator.ts";
import type { CaptureHostMessage, StructuredWorkedRule } from "./types.ts";

export interface WorkspaceKernelHandle {
  readonly projectNamespace: string;
  readonly grant: GrantRecord;
  readonly coords: WorkspaceCoordinates;
  readonly repo: SqliteScientistRepository;
  readonly kernel: ScientistKernel;
  readonly adapter: CodexHostAdapter;
  close(): void;
}

export type WorkspaceNotebookInspectionResult =
  | {
      readonly status: "ok";
      readonly projectNamespace: string;
      readonly grant: GrantRecord;
      readonly repo: SqliteScientistRepository;
      close(): void;
    }
  | { readonly status: "blank"; readonly projectNamespace: string }
  | {
      readonly status: "revoked";
      readonly projectNamespace: string;
      readonly grantPrincipal: string;
      readonly reason: string;
    }
  | { readonly status: "unavailable"; readonly projectNamespace: string; readonly reason: string };

/**
 * Strictly read-only notebook inspector (O1.2 S-3):
 * - Opens SQLite with `readOnly: true` (no schema init, no WAL pragma, no chmod);
 * - Never calls `observeWorkspace` and never writes session metadata or files;
 * - Returns `unavailable`, `blank`, `revoked` (with `grantPrincipal`), or `ok` (with read-only `repo`).
 */
export function inspectWorkspaceNotebook(
  workspaceDir: string,
  options?: { readonly nowMs?: number },
): WorkspaceNotebookInspectionResult {
  const absWorkspace = resolve(workspaceDir);
  const resolvedStorage = resolveLearningStorage(absWorkspace);
  if (resolvedStorage.mode === "unavailable") {
    return {
      status: "unavailable",
      projectNamespace: resolvedStorage.projectNamespace,
      reason: resolvedStorage.reason,
    };
  }
  const projectNamespace = resolvedStorage.projectNamespace;
  const dbPath = join(resolvedStorage.dir, "notebook.sqlite");
  try {
    const st = lstatSync(dbPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { status: "unavailable", projectNamespace, reason: "sqlite.unsafe_path" };
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { status: "blank", projectNamespace };
    }
    return { status: "unavailable", projectNamespace, reason: "storage_stat_failed" };
  }

  let repo: SqliteScientistRepository;
  try {
    repo = new SqliteScientistRepository({ dbPath, readOnly: true });
  } catch (err) {
    const reason = err instanceof Error ? err.message : "storage_open_failed";
    const mismatchPrefix = "sqlite.read_only_schema_mismatch:";
    if (reason.startsWith(mismatchPrefix)) {
      const version = Number(reason.slice(mismatchPrefix.length));
      if (
        Number.isInteger(version) &&
        version >= 1 &&
        version < OLDEST_MIGRATABLE_SQLITE_SCHEMA_VERSION
      ) {
        return { status: "unavailable", projectNamespace, reason: "notebook_schema_outdated" };
      }
      if (
        Number.isInteger(version) &&
        version >= OLDEST_MIGRATABLE_SQLITE_SCHEMA_VERSION &&
        version < CURRENT_SQLITE_SCHEMA_VERSION
      ) {
        if (walFramesWithoutIndex(dbPath)) {
          return { status: "unavailable", projectNamespace, reason: "sqlite.wal_index_missing" };
        }
        try {
          const migrator = new SqliteScientistRepository({ dbPath });
          migrator.close();
          repo = new SqliteScientistRepository({ dbPath, readOnly: true });
        } catch {
          return { status: "unavailable", projectNamespace, reason: "storage_unavailable" };
        }
      } else {
        return { status: "unavailable", projectNamespace, reason };
      }
    } else {
      return { status: "unavailable", projectNamespace, reason };
    }
  }

  try {
    const nowMs = options?.nowMs ?? Date.now();
    const grantId = `grant-${projectNamespace}`;
    const grant = repo.getGrant(grantId);
    if (!grant) {
      repo.close();
      return { status: "blank", projectNamespace };
    }
    if (
      grant.state !== "active" ||
      !repo.isSourceGrantActive(grant.grantId, grant.generation, nowMs, { projectNamespace })
    ) {
      repo.close();
      return {
        status: "revoked",
        projectNamespace,
        grantPrincipal: grant.principal,
        reason: grant.state !== "active" ? "grant_revoked" : "grant_expired",
      };
    }
    return {
      status: "ok",
      projectNamespace,
      grant,
      repo,
      close() {
        repo.close();
      },
    };
  } catch (err) {
    try {
      repo.close();
    } catch {
      // Ignore close error.
    }
    const reason = err instanceof Error ? err.message : "storage_read_failed";
    return { status: "unavailable", projectNamespace, reason };
  }
}

export function workspaceNotebookSchemaOutdated(dbPath: string): boolean {
  let db: SqliteDatabaseLike | null = null;
  try {
    db = openSqliteDatabase(dbPath, {
      readonly: true,
      create: false,
      snapshotWhenIdle: true,
    });
    db.exec("PRAGMA busy_timeout = 250;");
    const hasMigrations =
      db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
        .get() !== null;
    if (!hasMigrations) {
      return false;
    }
    const row = db
      .query("SELECT MAX(version) AS v FROM schema_migrations")
      .get() as { readonly v?: unknown } | null;
    const version =
      typeof row?.v === "number" ? row.v : typeof row?.v === "bigint" ? Number(row.v) : 0;
    return (
      Number.isInteger(version) &&
      version >= 1 &&
      version < OLDEST_MIGRATABLE_SQLITE_SCHEMA_VERSION
    );
  } catch {
    return false;
  } finally {
    if (db !== null) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export type ReadOnlyWorkspaceOpenResult =
  | { readonly status: "ok"; readonly handle: WorkspaceKernelHandle }
  | { readonly status: "blank"; readonly projectNamespace: string }
  | {
      readonly status: "revoked";
      readonly projectNamespace: string;
      readonly grantPrincipal: string;
      readonly reason: string;
    }
  | { readonly status: "unavailable"; readonly projectNamespace: string; readonly reason: string };

/**
 * Read-only workspace opener (Phase 2a RG-1):
 * - NEVER creates `.learning-scientist/` or `notebook.sqlite` when absent;
 * - NEVER auto-provisions or writes a grant when missing;
 * - Returns `blank` when notebook or grant does not exist, `revoked` when the existing grant
 *   is revoked/expired (preserving `grantPrincipal` for W-2 step-5 principal checks), or `ok`.
 */
export function openAuthorizedWorkspaceKernelReadOnly(
  workspaceDir: string,
  options?: {
    readonly observation?: WorkspaceObservation;
    readonly nowMs?: number;
  },
): ReadOnlyWorkspaceOpenResult {
  const absWorkspace = resolve(workspaceDir);
  const resolvedStorage = resolveLearningStorage(absWorkspace);
  if (resolvedStorage.mode === "unavailable") {
    return {
      status: "unavailable",
      projectNamespace: resolvedStorage.projectNamespace,
      reason: resolvedStorage.reason,
    };
  }
  const projectNamespace = resolvedStorage.projectNamespace;
  const dbPath = join(resolvedStorage.dir, "notebook.sqlite");
  if (!existsSync(dbPath)) {
    return { status: "blank", projectNamespace };
  }
  if (walFramesWithoutIndex(dbPath)) {
    return { status: "unavailable", projectNamespace, reason: "notebook_wal_index_missing" };
  }
  if (workspaceNotebookSchemaOutdated(dbPath)) {
    return { status: "unavailable", projectNamespace, reason: "notebook_schema_outdated" };
  }

  let repo: SqliteScientistRepository;
  try {
    repo = new SqliteScientistRepository({ dbPath });
  } catch {
    return { status: "unavailable", projectNamespace, reason: "storage_unavailable" };
  }
  let grant: GrantRecord | null;
  try {
    const grantId = `grant-${projectNamespace}`;
    grant = repo.getGrant(grantId);
  } catch {
    try {
      repo.close();
    } catch {
      // Ignore close error on failed grant read.
    }
    return { status: "unavailable", projectNamespace, reason: "storage_unavailable" };
  }
  if (!grant) {
    repo.close();
    return { status: "blank", projectNamespace };
  }

  const kernel = new ScientistKernel({ repository: repo });
  const observation: WorkspaceObservation = options?.observation ?? {
    kind: "non_git",
    worktreeId: "wt-workspace",
    hostObjectRevision: "workspace-v1",
  };
  let ws: ReturnType<ScientistKernel["observeWorkspace"]>;
  try {
    ws = kernel.observeWorkspace({
      projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation,
      ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });
  } catch {
    try {
      repo.close();
    } catch {
      // Ignore close error on failed workspace observation.
    }
    return { status: "unavailable", projectNamespace, reason: "storage_unavailable" };
  }
  if (ws.status !== "ok") {
    repo.close();
    if (
      ws.status === "revoked" ||
      grant.state !== "active" ||
      ws.reason.includes("grant_revoked") ||
      ws.reason.includes("grant_expired")
    ) {
      return {
        status: "revoked",
        projectNamespace,
        grantPrincipal: grant.principal,
        reason: ws.reason,
      };
    }
    return { status: "unavailable", projectNamespace, reason: ws.reason };
  }

  const adapter = new CodexHostAdapter(
    {
      adapterId: `codex-${projectNamespace}`,
      authenticatedPrincipal: grant.principal,
      declaredCapability: "compose",
      destination: grant.destination,
    },
    kernel,
  );

  return {
    status: "ok",
    handle: {
      projectNamespace,
      grant,
      coords: ws.coords,
      repo,
      kernel,
      adapter,
      close() {
        repo.close();
      },
    },
  };
}

/**
 * Opens the workspace's M1 SQLite WAL repository & ScientistKernel.
 * NOTE: `autoProvisionOfflineFixtureGrant` defaults to `true` ONLY for preauthorized local offline
 * CLI fixtures; trusted production hosts should pass `requireExistingGrant: true` so missing
 * grants always fail closed!
 */
export function openWorkspaceKernel(
  workspaceDir: string,
  options?: {
    readonly principal?: string;
    readonly observation?: WorkspaceObservation;
    readonly requireExistingGrant?: boolean;
  },
): WorkspaceKernelHandle {
  const absWorkspace = resolve(workspaceDir);
  const projectNamespace = workspaceProjectNamespace(absWorkspace);
  const principal = options?.principal ?? "local-workspace-user";
  const dbPath = join(learningDir(absWorkspace), "notebook.sqlite");
  if (existsSync(dbPath)) {
    if (walFramesWithoutIndex(dbPath)) {
      throw new Error("notebook_wal_index_missing");
    }
    if (workspaceNotebookSchemaOutdated(dbPath)) {
      throw new Error("notebook_schema_outdated");
    }
  }
  const repo = new SqliteScientistRepository({ dbPath });
  const kernel = new ScientistKernel({ repository: repo });

  const grantId = `grant-${projectNamespace}`;
  let grant = repo.getGrant(grantId);
  if (!grant) {
    if (options?.requireExistingGrant) {
      repo.close();
      throw new Error(`grant_missing:${grantId}`);
    }
    grant = {
      grantId,
      principal,
      projectNamespace,
      sourceBounds: {
        allowedSourceKinds: ["chat", "code", "document", "local_witness", "tool_result"],
      },
      purposes: [
        "compile",
        "inspect",
        "ingest",
        "settle",
        "correct",
        "host_compose",
        "host_supplement",
      ],
      destination: "codex-host",
      generation: 1,
      state: "active",
      updatedAt: Date.now(),
    };
    repo.putGrant(grant);
  }

  const observation: WorkspaceObservation = options?.observation ?? {
    kind: "non_git",
    worktreeId: "wt-workspace",
    hostObjectRevision: "workspace-v1",
  };
  const ws = kernel.observeWorkspace({
    projectNamespace,
    principal: grant.principal,
    grantId: grant.grantId,
    observation,
  });
  if (ws.status !== "ok") {
    repo.close();
    throw new Error(`Failed to initialize workspace epoch: ${ws.reason}`);
  }

  const adapter = new CodexHostAdapter(
    {
      adapterId: `codex-${projectNamespace}`,
      authenticatedPrincipal: grant.principal,
      declaredCapability: "compose",
      destination: grant.destination,
    },
    kernel,
  );

  return {
    projectNamespace,
    grant,
    coords: ws.coords,
    repo,
    kernel,
    adapter,
    close() {
      repo.close();
    },
  };
}

export function tryParseStructuredRule(detail: string | undefined): StructuredWorkedRule | null {
  if (!detail) return null;
  const marker = "\nSTRUCTURED_RULE_JSON:";
  const idx = detail.indexOf(marker);
  const raw = idx >= 0 ? detail.slice(idx + marker.length) : detail;
  const candidate = raw.split("\n", 1)[0]!.trim();
  if (!candidate.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(candidate) as Partial<StructuredWorkedRule>;
    if (parsed.format === "worked_rule_v1" && typeof parsed.ruleKind === "string") {
      return parsed as StructuredWorkedRule;
    }
  } catch {
    return null;
  }
  return null;
}

export function findLatestActiveRevisionForClaim(
  repo: SqliteScientistRepository,
  coords: WorkspaceCoordinates,
  claimKey: string,
): NoteRevisionRecord | null {
  const snapshot = repo.getLatestSnapshot(coords);
  if (!snapshot) return null;
  let best: NoteRevisionRecord | null = null;
  for (const revId of snapshot.revisionSet) {
    const rev = repo.getRevision(revId);
    const lc = repo.getLifecycle(revId);
    if (!rev || !lc || lc.retentionState !== "active") continue;
    if (rev.claimKey !== claimKey) continue;
    if (!best || rev.createdAt >= best.createdAt) {
      best = rev;
    }
  }
  return best;
}

export function findActiveConflictRevisionsForClaim(
  repo: SqliteScientistRepository,
  coords: WorkspaceCoordinates,
  baseClaimKey: string,
): readonly NoteRevisionRecord[] {
  const snapshot = repo.getLatestSnapshot(coords);
  if (!snapshot) return [];
  const latestMain = findLatestActiveRevisionForClaim(repo, coords, baseClaimKey);
  const latestMainRule = tryParseStructuredRule(latestMain?.effectiveContent.detail);
  const resolvedByApi = latestMainRule?.resolvedByDisputeApi === true;
  const resolvedIds = new Set(
    resolvedByApi ? (latestMainRule?.resolvedConflictRevisionIds ?? []) : [],
  );
  const prefix = `${baseClaimKey}#alt:`;
  const matches: NoteRevisionRecord[] = [];
  for (const revId of snapshot.revisionSet) {
    if (resolvedIds.has(revId)) continue;
    const rev = repo.getRevision(revId);
    const lc = repo.getLifecycle(revId);
    if (!rev || !lc || lc.retentionState !== "active") continue;
    if (
      latestMain &&
      resolvedByApi &&
      latestMainRule?.resolvesConflicts === true &&
      rev.createdAt <= latestMain.createdAt
    ) {
      continue;
    }
    if (rev.claimKey.startsWith(prefix) && rev.validity === "disputed") {
      matches.push(rev);
    }
  }
  return matches;
}

export function findActiveRevisionsForUnitPair(
  repo: SqliteScientistRepository,
  coords: WorkspaceCoordinates,
  outputUnit: string,
  inputUnit: string,
): readonly NoteRevisionRecord[] {
  const prefix = `rate:${outputUnit}_per_${inputUnit}`;
  const snapshot = repo.getLatestSnapshot(coords);
  if (!snapshot) return [];
  const matches: NoteRevisionRecord[] = [];
  for (const revId of snapshot.revisionSet) {
    const rev = repo.getRevision(revId);
    const lc = repo.getLifecycle(revId);
    if (!rev || !lc || lc.retentionState !== "active") continue;
    if (rev.claimKey === prefix || rev.claimKey.startsWith(`${prefix}@`)) {
      matches.push(rev);
    }
  }
  return matches;
}

export function rateClaimKey(rate: ExtractedLinearRate): string {
  const base = `rate:${rate.outputUnit}_per_${rate.inputUnit}`;
  return rate.condition ? `${base}@${rate.condition.conditionKey}` : base;
}

export function rateDomainTags(rate: ExtractedLinearRate): string[] {
  // Strictly unit-scoped domain tags — NEVER bare generic tags ("rate", "conversion") or bare mode
  // words ("quiet", "quiet_mode") so unrelated unit pairs sharing a mode name stay 100% isolated!
  const tags = [
    rate.outputUnit,
    `${rate.outputUnit}s`,
    rate.inputUnit,
    `${rate.inputUnit}s`,
  ];
  if (rate.condition) {
    tags.push(`${rate.outputUnit}:${rate.condition.conditionKey}`);
    tags.push(`${rate.inputUnit}:${rate.condition.conditionKey}`);
  }
  return Array.from(new Set(tags));
}

export function isWorkspacePaused(workspaceDir: string): boolean {
  const mgmtFile = managementPath(workspaceDir);
  if (!existsSync(mgmtFile)) return false;
  return LocalNoteManager.openDurable(mgmtFile).snapshot().paused;
}

export function normalizeMessageLineage(msg: CaptureHostMessage): string | null {
  return typeof msg.lineage === "string" && msg.lineage.trim().length > 0 ? msg.lineage.trim() : null;
}

export function isRestatementOfPrior(
  msg: CaptureHostMessage,
  rate: ExtractedLinearRate,
  priorRev: NoteRevisionRecord | null,
  priorRule: StructuredWorkedRule | null,
): boolean {
  if (!priorRev || priorRev.validity !== "supported_in_context" || priorRev.trustTier !== "confirmed" || !priorRule || priorRule.rate === undefined) {
    return false;
  }
  if (Math.abs(priorRule.rate - rate.rate) >= 1e-9) return false;
  const incomingLineage = normalizeMessageLineage(msg);
  const priorLineages = priorRule.lineages ?? [];
  if (incomingLineage !== null && priorLineages.includes(incomingLineage)) {
    return true;
  }
  return RESTATEMENT_TEXT_RE.test(msg.text);
}

export function findResolvedLegacyConflictRevisionIds(
  repo: SqliteScientistRepository,
  coords: WorkspaceCoordinates,
  baseClaimKey: string,
  priorRev: NoteRevisionRecord | null,
  priorRule: StructuredWorkedRule | null,
): readonly string[] {
  if (!priorRev || priorRule?.resolvedByDisputeApi !== true || priorRule?.resolvesConflicts !== true) {
    return [];
  }
  const snapshot = repo.getLatestSnapshot(coords);
  if (!snapshot) return [];
  const prefix = `${baseClaimKey}#alt:`;
  const resolved: string[] = [];
  for (const revId of snapshot.revisionSet) {
    const rev = repo.getRevision(revId);
    const lc = repo.getLifecycle(revId);
    if (!rev || !lc || lc.retentionState !== "active") continue;
    if (
      rev.claimKey.startsWith(prefix) &&
      rev.validity === "disputed" &&
      rev.createdAt <= priorRev.createdAt
    ) {
      resolved.push(rev.revisionId);
    }
  }
  return resolved;
}

export function isIndependentConflictWithPrior(
  msg: CaptureHostMessage,
  rate: ExtractedLinearRate,
  priorRev: NoteRevisionRecord | null,
  priorRule: StructuredWorkedRule | null,
): boolean {
  if (!priorRev || priorRev.validity !== "supported_in_context" || priorRev.trustTier !== "confirmed" || !priorRule || priorRule.rate === undefined) {
    return false;
  }
  if (Math.abs(priorRule.rate - rate.rate) < 1e-9) return false;
  if (priorRule.resolvedByDisputeApi === true) return true;
  const incomingLineage = normalizeMessageLineage(msg);
  const priorLineages = priorRule.lineages ?? [];
  // If ANY independent source other than `incomingLineage` still supports the prior rate,
  // updating `incomingLineage` (or adding a new lineage) leaves an unresolved disagreement!
  return (
    incomingLineage !== null &&
    priorLineages.length > 0 &&
    priorLineages.some((lin) => lin !== incomingLineage)
  );
}
