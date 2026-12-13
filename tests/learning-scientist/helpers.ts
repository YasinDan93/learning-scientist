import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import { InMemoryScientistRepository } from "../../src/learning-scientist/store/memory-repository.ts";
import type { ScientistRepository } from "../../src/learning-scientist/store/repository.ts";
import {
  SqliteScientistRepository,
  type SqliteRepositoryOptions,
} from "../../src/learning-scientist/store/sqlite-repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type DurableScope,
  type EventDisposition,
  type EvidenceEdgeRecord,
  type ExposureState,
  type GrantPurpose,
  type GrantRecord,
  type NoteKind,
  type NoteRevisionRecord,
  type TrustTier,
  type RecallLifecycleRecord,
  type SourceKind,
  type WorkspaceCoordinates,
} from "../../src/learning-scientist/store/types.ts";

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function makeWritableBestEffort(target: string): void {
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      try {
        chmodSync(target, 0o700);
      } catch {
        // Best-effort permission reset for teardown.
      }
      for (const entry of readdirSync(target)) {
        makeWritableBestEffort(join(target, entry));
      }
    } else {
      try {
        chmodSync(target, 0o600);
      } catch {
        // Best-effort permission reset for teardown.
      }
    }
  } catch {
    // Ignore missing or unreadable entries during teardown.
  }
}

/**
 * Removes a temporary test directory with retry on Windows SQLite handle
 * teardown races (EBUSY / EPERM / ENOTEMPTY). Never fails a test on teardown.
 */
export function removeDirWithRetry(dir: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES" && code !== "ENOTEMPTY") {
        throw error;
      }
      if (code === "EPERM" || code === "EACCES") {
        makeWritableBestEffort(dir);
      }
      if (attempt >= 20) return;
      sleepSyncMs(100);
    }
  }
}

export interface TempSqliteFixture {
  readonly dir: string;
  readonly dbPath: string;
  readonly repo: SqliteScientistRepository;
  readonly kernel: ScientistKernel;
  reopen(options?: Partial<SqliteRepositoryOptions> & { readonly now?: () => number }): {
    readonly repo: SqliteScientistRepository;
    readonly kernel: ScientistKernel;
  };
  cleanup(): void;
}

export function createTempSqliteFixture(
  options: Partial<SqliteRepositoryOptions> & { readonly now?: () => number } = {},
): TempSqliteFixture {
  const dir = mkdtempSync(join(tmpdir(), "learning-scientist-1b1-"));
  const dbPath = join(dir, "vault", "scientist.sqlite");
  const openHandles: SqliteScientistRepository[] = [];

  const openRepo = (overrides: Partial<SqliteRepositoryOptions> = {}) => {
    const repo = new SqliteScientistRepository({
      dbPath,
      busyTimeoutMs: options.busyTimeoutMs ?? 200,
      maxBusyRetries: options.maxBusyRetries ?? 4,
      retryBackoffMs: options.retryBackoffMs ?? 10,
      onBusyRetry: options.onBusyRetry,
      ...overrides,
    });
    openHandles.push(repo);
    return repo;
  };

  const repo = openRepo();
  const kernel = new ScientistKernel({ repository: repo, now: options.now });

  return {
    dir,
    dbPath,
    repo,
    kernel,
    reopen(overrides = {}) {
      const { now: nextNow, ...repoOverrides } = overrides;
      const nextRepo = openRepo(repoOverrides);
      const nextKernel = new ScientistKernel({ repository: nextRepo, now: nextNow ?? options.now });
      return { repo: nextRepo, kernel: nextKernel };
    },
    cleanup() {
      for (const handle of openHandles) {
        try {
          handle.close();
        } catch {
          // Ignore double-close.
        }
      }
      removeDirWithRetry(dir);
    },
  };
}

export function createMemoryFixture(now?: () => number): {
  readonly repo: InMemoryScientistRepository;
  readonly kernel: ScientistKernel;
} {
  const repo = new InMemoryScientistRepository();
  const kernel = new ScientistKernel({ repository: repo, now });
  return { repo, kernel };
}

export function makeGrant(overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    grantId: overrides.grantId ?? "grant-p-1",
    principal: overrides.principal ?? "local-user-1",
    projectNamespace: overrides.projectNamespace ?? "proj-P",
    sourceBounds: overrides.sourceBounds ?? {
      allowedSourceKinds: ["chat", "code", "document", "local_witness", "tool_result"],
    },
    purposes: overrides.purposes ?? ([
      "compile",
      "inspect",
      "ingest",
      "settle",
      "correct",
      "host_compose",
      "host_supplement",
    ] as GrantPurpose[]),
    destination: overrides.destination ?? "local-codex-sim",
    generation: overrides.generation ?? 1,
    state: overrides.state ?? "active",
    expiresAt: overrides.expiresAt ?? null,
    updatedAt: overrides.updatedAt ?? 1_000,
  };
}

export function makeRevision(input: {
  readonly revisionId: string;
  readonly parentRevisionId?: string | null;
  readonly supersededTargetRevisionId?: string | null;
  readonly scope?: DurableScope;
  readonly projectNamespace?: string;
  readonly claimKey: string;
  readonly kind?: NoteKind;
  readonly label: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail: string;
  readonly tags: readonly string[];
  readonly applicability?: string;
  readonly validity?: NoteRevisionRecord["validity"];
  readonly trustTier?: TrustTier;
  readonly level?: number;
  readonly lang?: string | null;
  readonly sourceKind?: SourceKind;
  readonly sourceRef?: string;
  readonly originatingTaskId?: string;
  readonly grantId?: string;
  readonly grantGeneration?: number;
  readonly createdAt?: number;
  readonly counterexample?: string | null;
  readonly exceptionText?: string | null;
  readonly nextCheck?: string | null;
  readonly author?: string | null;
}): NoteRevisionRecord {
  return {
    revisionId: input.revisionId,
    parentRevisionId: input.parentRevisionId ?? null,
    supersededTargetRevisionId: input.supersededTargetRevisionId ?? null,
    scope: input.scope ?? "project",
    projectNamespace: input.projectNamespace ?? "proj-P",
    claimKey: input.claimKey,
    kind: input.kind ?? "decision",
    effectiveContent: {
      label: input.label,
      summary: input.summary,
      conditions: input.conditions,
      detail: input.detail,
      tags: [...input.tags],
    },
    applicability: input.applicability ?? "project-default",
    validity: input.validity ?? "supported_in_context",
    trustTier:
      input.trustTier ??
      ((input.validity ?? "supported_in_context") === "proposed" ? "proposal" : "confirmed"),
    ...(input.level !== undefined ? { level: input.level } : {}),
    ...(input.lang !== undefined ? { lang: input.lang } : {}),
    provenance: {
      sourceKind: input.sourceKind ?? "chat",
      sourceRef: input.sourceRef ?? "chat:turn-0",
      observedAt: input.createdAt ?? 1_000,
      originatingTaskId: input.originatingTaskId ?? "task-1",
    },
    grantId: input.grantId ?? "grant-p-1",
    grantGeneration: input.grantGeneration ?? 1,
    createdAt: input.createdAt ?? 1_000,
    counterexample: input.counterexample ?? null,
    exceptionText: input.exceptionText ?? null,
    nextCheck: input.nextCheck ?? null,
    author: input.author ?? null,
  };
}

export function makeLifecycle(input: {
  readonly revisionId: string;
  readonly projectNamespace?: string;
  readonly scope?: DurableScope;
  readonly exposure?: ExposureState;
  readonly mandatory?: boolean;
  readonly mandatoryScope?: "all_tasks" | "matching_tags_only";
  readonly pinned?: boolean;
  readonly updatedAt?: number;
}): RecallLifecycleRecord {
  return {
    revisionId: input.revisionId,
    projectNamespace: input.projectNamespace ?? "proj-P",
    scope: input.scope ?? "project",
    exposure: input.exposure ?? "summary",
    retentionState: "active",
    dependencyInvalidated: false,
    invalidationReason: null,
    erasureMarker: null,
    updatedAt: input.updatedAt ?? 1_000,
    mandatory: input.mandatory ?? false,
    ...(input.mandatoryScope !== undefined ? { mandatoryScope: input.mandatoryScope } : {}),
    pinned: input.pinned ?? false,
  };
}

export function makeEvidence(input: {
  readonly edgeId: string;
  readonly projectNamespace?: string;
  readonly originatingTaskId?: string;
  readonly observationId: string;
  readonly sourceKind?: SourceKind;
  readonly grantId?: string;
  readonly grantGeneration?: number;
  readonly targetRevisionId: string;
  readonly outcome?: "observed" | "gap";
  readonly outcomeDetail: string;
  readonly boundObjectId?: string | null;
  readonly boundObjectVersion?: string | null;
  readonly contentIdentity?: string | null;
  readonly worktreeId?: string | null;
  readonly exactLocator?: string | null;
  readonly createdAt?: number;
}): EvidenceEdgeRecord {
  return {
    edgeId: input.edgeId,
    projectNamespace: input.projectNamespace ?? "proj-P",
    originatingTaskId: input.originatingTaskId ?? "task-1",
    observationId: input.observationId,
    sourceKind: input.sourceKind ?? "chat",
    grantId: input.grantId ?? "grant-p-1",
    grantGeneration: input.grantGeneration ?? 1,
    targetRevisionId: input.targetRevisionId,
    outcome: input.outcome ?? "observed",
    outcomeDetail: input.outcomeDetail,
    boundObjectId: input.boundObjectId ?? null,
    boundObjectVersion: input.boundObjectVersion ?? null,
    contentIdentity: input.contentIdentity ?? null,
    ...(input.worktreeId !== undefined ? { worktreeId: input.worktreeId } : {}),
    exactLocator: input.exactLocator ?? null,
    createdAt: input.createdAt ?? 1_000,
  };
}

export function seedPublishedNote(input: {
  readonly kernel: ScientistKernel;
  readonly coords: WorkspaceCoordinates;
  readonly grant: GrantRecord;
  readonly eventId: string;
  readonly commitId: string;
  readonly revision: NoteRevisionRecord;
  readonly lifecycle: RecallLifecycleRecord;
  readonly evidence?: readonly EvidenceEdgeRecord[];
  readonly text?: string;
  readonly nowMs?: number;
}): { readonly snapshotRevision: number; readonly cursor: number } {
  const nowMs = input.nowMs ?? input.revision.createdAt;
  const ingested = input.kernel.ingest({
    coords: input.coords,
    principal: input.grant.principal,
    grantId: input.grant.grantId,
    eventId: input.eventId,
    intent: "observe",
    authority: "authorized_user",
    sourceKind: input.revision.provenance.sourceKind,
    text: input.text ?? input.revision.effectiveContent.summary,
    observedAt: nowMs,
    artifactBinding:
      input.evidence?.[0]?.boundObjectId && input.evidence?.[0]?.boundObjectVersion
        ? {
            boundObjectId: input.evidence[0].boundObjectId,
            boundObjectVersion: input.evidence[0].boundObjectVersion,
            contentIdentity: input.evidence[0].contentIdentity,
          }
        : null,
  });
  if (ingested.status !== "accepted") {
    throw new Error(`seedPublishedNote.ingest_failed:${ingested.status}`);
  }
  const stream = input.kernel.repository.getStreamEpoch(input.coords)!;
  const dispositions: EventDisposition[] = [
    {
      eventId: ingested.event.eventId,
      sequence: ingested.event.sequence,
      kind: "published_revision",
      publishedRevisionId: input.revision.revisionId,
    },
  ];
  const edges = input.evidence ?? [
    makeEvidence({
      edgeId: `edge-${input.revision.revisionId}`,
      projectNamespace: input.coords.projectNamespace,
      observationId: `obs-${input.eventId}`,
      sourceKind: input.revision.provenance.sourceKind,
      grantId: input.grant.grantId,
      grantGeneration: input.grant.generation,
      targetRevisionId: input.revision.revisionId,
      outcomeDetail: "Seeded evidence",
      createdAt: nowMs,
    }),
  ];

  const payloadDigest = syncCanonicalSha256({
    commitId: input.commitId,
    dispositions,
    newRevisions: [input.revision],
    newEvidenceEdges: edges,
  });

  const settled = input.kernel.settle({
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    coords: input.coords,
    principal: input.grant.principal,
    grantId: input.grant.grantId,
    expectedGrantGeneration: input.grant.generation,
    expectedSnapshotRevision: stream.snapshotRevision,
    commitId: input.commitId,
    writerId: "seed-writer",
    payloadDigest,
    dispositions,
    eventPayloadDigests: { [ingested.event.eventId]: ingested.event.payloadDigest },
    newRevisions: [input.revision],
    newLifecycles: [input.lifecycle],
    newEvidenceEdges: edges,
    nowMs,
  });
  if (settled.status !== "published") {
    throw new Error(`seedPublishedNote.settle_failed:${settled.status}:${"reason" in settled ? settled.reason : ""}`);
  }
  return {
    snapshotRevision: settled.snapshot.snapshotRevision,
    cursor: settled.snapshot.contiguousCursor,
  };
}

/** Scans raw bytes of SQLite .db, -wal, and -shm files on disk for any leaked canary substring (C05 / C11). */
export function countCanaryOccurrencesOnDisk(dbPath: string, canary: string): number {
  const needle = Buffer.from(canary, "utf8");
  let count = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!existsSync(candidate)) continue;
    const raw = readFileSync(candidate);
    let offset = 0;
    while (offset <= raw.length - needle.length) {
      const idx = raw.indexOf(needle, offset);
      if (idx < 0) break;
      count += 1;
      offset = idx + 1;
    }
  }
  return count;
}

export function initGitStream(
  kernel: ScientistKernel,
  grant: GrantRecord,
  repo: ScientistRepository,
  worktreeId = "wt-main",
  ref = "main",
  headCommit = "commit-1000",
  nowMs = 1_000,
): WorkspaceCoordinates {
  repo.putGrant(grant);
  const obs = kernel.observeWorkspace({
    projectNamespace: grant.projectNamespace,
    principal: grant.principal,
    grantId: grant.grantId,
    observation: {
      kind: "git",
      worktreeId,
      ref,
      headCommit,
      parentCommit: "commit-0000",
    },
    nowMs,
  });
  if (obs.status !== "ok") throw new Error(`initGitStream_failed:${obs.reason}`);
  return obs.coords;
}
