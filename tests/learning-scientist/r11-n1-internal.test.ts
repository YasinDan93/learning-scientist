import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  contentHash,
  contentHashRawLegacy,
} from "../../src/learning-scientist/core/content-hash.ts";
import { inferLegacyEntryKindFromNoteKind } from "../../src/learning-scientist/core/entry-taxonomy.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import {
  inspectWorkspaceNotebook,
  openAuthorizedWorkspaceKernelReadOnly,
  openWorkspaceKernel,
} from "../../src/learning-scientist/session/workspace-store.ts";
import { InMemoryScientistRepository } from "../../src/learning-scientist/store/memory-repository.ts";
import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  OLDEST_MIGRATABLE_SQLITE_SCHEMA_VERSION,
  SqliteScientistRepository,
} from "../../src/learning-scientist/store/sqlite-repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type EventDisposition,
  type NoteRevisionRecord,
} from "../../src/learning-scientist/store/types.ts";
import {
  createTempSqliteFixture,
  initGitStream,
  makeGrant,
  makeLifecycle,
  makeRevision,
  type TempSqliteFixture,
} from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const LS_DIR = join(REPO_ROOT, "src/learning-scientist");

const MINIMAL_V3_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_meta (
  project_namespace TEXT PRIMARY KEY,
  cache_generation INTEGER NOT NULL DEFAULT 0,
  physical_cleanup_pending INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  grant_id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  project_namespace TEXT NOT NULL,
  source_bounds_json TEXT NOT NULL,
  purposes_json TEXT NOT NULL,
  destination TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
  expires_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS stream_epochs (
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'parked', 'closed')),
  snapshot_revision INTEGER NOT NULL DEFAULT 0,
  contiguous_cursor INTEGER NOT NULL DEFAULT 0,
  last_ingested_seq INTEGER NOT NULL DEFAULT 0,
  cache_generation INTEGER NOT NULL DEFAULT 0,
  workspace_anchor_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id)
);
CREATE TABLE IF NOT EXISTS note_revisions (
  revision_id TEXT PRIMARY KEY,
  parent_revision_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'personal', 'team')),
  project_namespace TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pattern', 'mistake', 'question', 'decision')),
  effective_content_json TEXT NOT NULL,
  applicability TEXT NOT NULL,
  validity TEXT NOT NULL CHECK (validity IN ('proposed', 'supported_in_context', 'disputed', 'superseded')),
  provenance_json TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  superseded_target_revision_id TEXT,
  counterexample TEXT,
  exception_text TEXT,
  next_check TEXT,
  author TEXT,
  strategy TEXT
);
CREATE INDEX IF NOT EXISTS idx_note_revisions_project_claim
  ON note_revisions (project_namespace, scope, claim_key);
CREATE TABLE IF NOT EXISTS evidence_edges (
  edge_id TEXT PRIMARY KEY,
  project_namespace TEXT NOT NULL,
  originating_task_id TEXT NOT NULL,
  observation_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  target_revision_id TEXT NOT NULL,
  outcome TEXT NOT NULL,
  outcome_detail TEXT NOT NULL,
  bound_object_id TEXT,
  bound_object_version TEXT,
  created_at INTEGER NOT NULL,
  worktree_id TEXT,
  exact_locator TEXT,
  content_identity TEXT,
  dated_receipt TEXT,
  dependency_invalidated INTEGER NOT NULL DEFAULT 0,
  invalidation_reason TEXT
);
CREATE TABLE IF NOT EXISTS note_lifecycle (
  revision_id TEXT PRIMARY KEY,
  project_namespace TEXT NOT NULL,
  scope TEXT NOT NULL,
  exposure TEXT NOT NULL,
  retention_state TEXT NOT NULL,
  dependency_invalidated INTEGER NOT NULL DEFAULT 0,
  invalidation_reason TEXT,
  erasure_marker TEXT,
  updated_at INTEGER NOT NULL,
  mandatory INTEGER NOT NULL DEFAULT 0,
  mandatory_scope TEXT NOT NULL DEFAULT 'all_tasks',
  pinned INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS snapshots (
  schema_version INTEGER NOT NULL,
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  snapshot_revision INTEGER NOT NULL,
  contiguous_cursor INTEGER NOT NULL,
  revision_set_json TEXT NOT NULL,
  dependency_set_json TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  workspace_anchor_json TEXT,
  local_probe_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, snapshot_revision)
);
CREATE TABLE IF NOT EXISTS commit_receipts (
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  published_snapshot_revision INTEGER NOT NULL,
  published_cursor INTEGER NOT NULL,
  dispositions_json TEXT NOT NULL,
  event_ids_json TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, commit_id)
);
CREATE TABLE IF NOT EXISTS committed_events (
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, event_id)
);
CREATE TABLE IF NOT EXISTS delivery_receipts (
  delivery_id TEXT PRIMARY KEY,
  packet_id TEXT NOT NULL,
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  snapshot_revision INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  observed_visibility TEXT NOT NULL,
  usage_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conflicts (
  conflict_id TEXT PRIMARY KEY,
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  base_revision_id TEXT NOT NULL,
  proposals_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ingested_events (
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  intent TEXT NOT NULL,
  authority TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  source_kind TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  state TEXT NOT NULL,
  scoped_claim_key_json TEXT,
  base_revision_id TEXT,
  replay_locator_json TEXT,
  bound_object_id TEXT,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, event_id),
  UNIQUE (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, sequence)
);
`;

function shaFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function createV3Db(dbPath: string, journalMode: "WAL" | "DELETE" = "WAL"): Database {
  const db = new Database(dbPath, { create: true });
  db.exec(`PRAGMA journal_mode = ${journalMode};`);
  db.exec(MINIMAL_V3_DDL);
  for (const v of [1, 2, 3]) {
    db.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(v, 1_000);
  }
  db.exec("PRAGMA user_version = 1;");
  return db;
}

function insertV3Rev(
  db: Database,
  row: {
    id: string;
    parent?: string | null;
    validity: string;
    kind?: string;
    ns?: string;
    claim?: string;
    rawContent?: string;
    rawProv?: string;
    tags?: unknown[];
    createdAt: number;
  },
): void {
  const content =
    row.rawContent ??
    JSON.stringify({
      label: `L-${row.id}`,
      summary: `S-${row.id}`,
      conditions: "",
      detail: `D-${row.id}`,
      tags: row.tags ?? [],
    });
  const prov =
    row.rawProv ??
    JSON.stringify({
      sourceKind: "chat",
      sourceRef: `ref-${row.id}`,
      observedAt: row.createdAt,
      originatingTaskId: "t1",
    });
  db.query(
    `INSERT INTO note_revisions (
      revision_id, parent_revision_id, scope, project_namespace, claim_key, kind,
      effective_content_json, applicability, validity, provenance_json, grant_id, grant_generation,
      created_at, superseded_target_revision_id, counterexample, exception_text, next_check, author, strategy
    ) VALUES (?, ?, 'project', ?, ?, ?, ?, '', ?, ?, 'grant-1', 1, ?, NULL, NULL, NULL, NULL, NULL, NULL)`,
  ).run(
    row.id,
    row.parent ?? null,
    row.ns ?? "proj-int",
    row.claim ?? `claim-${row.id}`,
    row.kind ?? "decision",
    content,
    row.validity,
    prov,
    row.createdAt,
  );
}

describe("r11 N1 internal verification", () => {
  const tempDirs: string[] = [];
  const tempFixtures: TempSqliteFixture[] = [];

  afterEach(() => {
    while (tempFixtures.length > 0) {
      tempFixtures.pop()!.cleanup();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        chmodSync(dir, 0o700);
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTmp(tag: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `ls-n1-int-${tag}-`)));
    tempDirs.push(dir);
    return dir;
  }

  test("N1-INT-01 memory and sqlite repositories enforce identical v4 validation, atomicity, hash computation, and abstract taxonomy", () => {
    expect(CURRENT_SQLITE_SCHEMA_VERSION).toBe(4);
    expect(OLDEST_MIGRATABLE_SQLITE_SCHEMA_VERSION).toBe(3);
    expect(inferLegacyEntryKindFromNoteKind("abstract")).toBe("decision_or_rule");

    const runParity = (backend: "memory" | "sqlite") => {
      let clock = 50_000;
      const fx = backend === "sqlite" ? createTempSqliteFixture({ now: () => (clock += 5) }) : null;
      if (fx) tempFixtures.push(fx);
      const repo = fx ? fx.repo : new InMemoryScientistRepository();
      const kernel = fx ? fx.kernel : new ScientistKernel({ repository: repo, now: () => (clock += 5) });
      const grant = makeGrant({ updatedAt: clock });
      const coords = initGitStream(kernel, grant, repo, "wt-par", "refs/heads/main", "commit-par-0", clock);

      // 1. Valid write ignores caller contentHash, sets default level=0, lang=null, and accepts reserved values.
      const ing1 = kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-ok-1",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Valid abstract auto note.",
        observedAt: (clock += 5),
      });
      expect(ing1.status).toBe("accepted");
      if (ing1.status !== "accepted") throw new Error("ingest failed");

      const rev1: NoteRevisionRecord = {
        ...makeRevision({
          revisionId: "rev-par-ok",
          claimKey: "par-claim",
          kind: "abstract",
          label: "Abstract label",
          summary: "Abstract summary",
          conditions: "Cond",
          detail: "Detail",
          tags: ["Alpha", "alpha", "Beta"],
          validity: "supported_in_context",
          trustTier: "auto",
          createdAt: clock,
        }),
        contentHash: "sha256:caller-tampered",
      };
      const disp1: EventDisposition[] = [
        { eventId: "evt-ok-1", sequence: 1, kind: "published_revision", publishedRevisionId: rev1.revisionId },
      ];
      const s1 = kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 0,
        commitId: "commit-par-1",
        writerId: "w",
        payloadDigest: syncCanonicalSha256({ disp1, rev1 }),
        dispositions: disp1,
        eventPayloadDigests: { "evt-ok-1": ing1.event.payloadDigest },
        newRevisions: [rev1],
        newLifecycles: [makeLifecycle({ revisionId: rev1.revisionId, updatedAt: clock })],
        newEvidenceEdges: [],
        nowMs: (clock += 5),
      });
      expect(s1.status).toBe("published");
      const stored1 = repo.getRevision(rev1.revisionId)!;
      const expectedHash = contentHash({
        kind: "abstract",
        claimKey: "par-claim",
        label: "Abstract label",
        summary: "Abstract summary",
        conditions: "Cond",
        detail: "Detail",
        tags: ["Alpha", "alpha", "Beta"],
        applicability: "project-default",
        level: 0,
        evidencePointer: "chat:turn-0",
      });
      expect(stored1.trustTier).toBe("auto");
      expect(stored1.level).toBe(0);
      expect(stored1.lang).toBeNull();
      expect(stored1.contentHash).toBe(expectedHash);

      // 2. Atomic batch rollback: 1st revision valid, 2nd revision invalid -> NEITHER stored!
      const ing2 = kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-bad-2",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Atomic batch check 1.",
        observedAt: (clock += 5),
      });
      const ing3 = kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-bad-3",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Atomic batch check 2.",
        observedAt: (clock += 5),
      });
      if (ing2.status !== "accepted" || ing3.status !== "accepted") throw new Error("ingest failed");

      const goodInBatch = makeRevision({
        revisionId: "rev-batch-good",
        claimKey: "batch-good",
        label: "G",
        summary: "G",
        conditions: "C",
        detail: "D",
        tags: ["batch"],
        validity: "supported_in_context",
        trustTier: "confirmed",
        createdAt: clock,
      });
      const badInBatch = {
        ...makeRevision({
          revisionId: "rev-batch-bad",
          claimKey: "batch-bad",
          label: "B",
          summary: "B",
          conditions: "C",
          detail: "D",
          tags: ["batch"],
          validity: "proposed",
          trustTier: "proposal",
          createdAt: clock,
        }),
        trustTier: "confirmed",
      } as unknown as NoteRevisionRecord;
      const dispBatch: EventDisposition[] = [
        { eventId: "evt-bad-2", sequence: 2, kind: "published_revision", publishedRevisionId: goodInBatch.revisionId },
        { eventId: "evt-bad-3", sequence: 3, kind: "published_revision", publishedRevisionId: badInBatch.revisionId },
      ];
      expect(() =>
        kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          principal: grant.principal,
          grantId: grant.grantId,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: 1,
          commitId: "commit-par-batch-bad",
          writerId: "w",
          payloadDigest: syncCanonicalSha256({ dispBatch, goodInBatch, badInBatch }),
          dispositions: dispBatch,
          eventPayloadDigests: {
            "evt-bad-2": ing2.event.payloadDigest,
            "evt-bad-3": ing3.event.payloadDigest,
          },
          newRevisions: [goodInBatch, badInBatch],
          newLifecycles: [
            makeLifecycle({ revisionId: goodInBatch.revisionId, updatedAt: clock }),
            makeLifecycle({ revisionId: badInBatch.revisionId, updatedAt: clock }),
          ],
          newEvidenceEdges: [],
          nowMs: (clock += 5),
        }),
      ).toThrow(/invalid_validity_trust_tier_pair/);
      expect(repo.getRevision(goodInBatch.revisionId)).toBeNull();
      expect(repo.getRevision(badInBatch.revisionId)).toBeNull();
      expect(repo.getStreamEpoch(coords)?.snapshotRevision).toBe(1);

      // 3. revertNote validates & computes hash identically.
      const badRevertRev = {
        ...makeRevision({
          revisionId: "rev-revert-bad",
          parentRevisionId: rev1.revisionId,
          supersededTargetRevisionId: rev1.revisionId,
          claimKey: "par-claim",
          label: "Bad revert",
          summary: "Bad revert",
          conditions: "C",
          detail: "D",
          tags: ["rev"],
          createdAt: clock,
        }),
        level: 1.5,
      } as unknown as NoteRevisionRecord;
      expect(() =>
        repo.revertNote({
          coords,
          principal: grant.principal,
          grantId: grant.grantId,
          expectedGrantGeneration: grant.generation,
          targetRevisionId: rev1.revisionId,
          replacementRevision: badRevertRev,
          replacementLifecycle: makeLifecycle({ revisionId: badRevertRev.revisionId, updatedAt: clock }),
          commitId: "commit-revert-bad",
          nowMs: (clock += 5),
        }),
      ).toThrow(/invalid_level/);
      expect(repo.getRevision(badRevertRev.revisionId)).toBeNull();

      const okRevertRev = makeRevision({
        revisionId: "rev-revert-ok",
        parentRevisionId: rev1.revisionId,
        supersededTargetRevisionId: rev1.revisionId,
        claimKey: "par-claim",
        label: "Reverted",
        summary: "Reverted rule",
        conditions: "C",
        detail: "D",
        tags: ["RevTag"],
        validity: "supported_in_context",
        trustTier: "confirmed",
        level: 2,
        lang: "en",
        createdAt: (clock += 5),
      });
      const revRes = repo.revertNote({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        targetRevisionId: rev1.revisionId,
        replacementRevision: okRevertRev,
        replacementLifecycle: makeLifecycle({ revisionId: okRevertRev.revisionId, updatedAt: clock }),
        commitId: "commit-revert-ok",
        nowMs: clock,
      });
      expect(revRes.status).toBe("reverted");
      if (revRes.status !== "reverted") throw new Error("revert failed");
      expect(revRes.newRevision.level).toBe(2);
      expect(revRes.newRevision.lang).toBe("en");
      expect(revRes.newRevision.contentHash).toBe(repo.getRevision(okRevertRev.revisionId)?.contentHash);

      return {
        hash1: stored1.contentHash,
        hash2: revRes.newRevision.contentHash,
      };
    };

    expect(runParity("memory")).toEqual(runParity("sqlite"));
  });

  test("N1-INT-02 migration handles depth 1000 vs 1001 ancestry limit, self-cycle, non-object JSON, and malformed provenance", () => {
    const dir = makeTmp("depth");
    const dbPath = join(dir, "notebook.sqlite");
    const db = createV3Db(dbPath);
    db.exec("BEGIN;");
    insertV3Rev(db, { id: "d0", validity: "proposed", createdAt: 1000 });
    for (let i = 1; i <= 1001; i += 1) {
      insertV3Rev(db, { id: `d${i}`, parent: `d${i - 1}`, validity: "disputed", createdAt: 1000 + i });
    }
    insertV3Rev(db, { id: "self-loop", parent: "self-loop", validity: "disputed", createdAt: 3000 });
    insertV3Rev(db, { id: "json-null", validity: "supported_in_context", rawContent: "null", createdAt: 3001 });
    insertV3Rev(db, { id: "json-arr", validity: "supported_in_context", rawContent: "[1,2]", createdAt: 3002 });
    insertV3Rev(db, { id: "bad-prov", validity: "supported_in_context", rawProv: "{bad", tags: ["Ok"], createdAt: 3003 });
    db.exec("COMMIT;");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.close();

    const repo = new SqliteScientistRepository({ dbPath });
    expect(repo.getSchemaVersion()).toBe(4);
    expect(repo.getRevision("d1000")?.trustTier).toBe("proposal");
    expect(repo.getRevision("d1001")?.trustTier).toBe("confirmed");
    expect(repo.getRevision("self-loop")?.trustTier).toBe("confirmed");
    repo.close();

    const check = new Database(dbPath, { readonly: true });
    try {
      const rNull = check
        .query("SELECT content_hash FROM note_revisions WHERE revision_id = 'json-null'")
        .get() as { content_hash: string };
      expect(rNull.content_hash).toBe(
        contentHashRawLegacy({ kind: "decision", claimKey: "claim-json-null", raw: "null" }),
      );
      const rArr = check
        .query("SELECT content_hash FROM note_revisions WHERE revision_id = 'json-arr'")
        .get() as { content_hash: string };
      expect(rArr.content_hash).toBe(
        contentHashRawLegacy({ kind: "decision", claimKey: "claim-json-arr", raw: "[1,2]" }),
      );
      const badProvTags = check
        .query("SELECT COUNT(*) AS n FROM revision_tags WHERE revision_id = 'bad-prov'")
        .get() as { n: number };
      expect(badProvTags.n).toBe(1);
    } finally {
      check.close();
    }
  });

  test("N1-INT-03 DELETE-mode v3 sabotage preserves exact bytes and journal_mode; unwritable backup dir aborts migration", () => {
    const dir1 = makeTmp("del-rb");
    const p1 = join(dir1, "notebook.sqlite");
    const db1 = createV3Db(p1, "DELETE");
    insertV3Rev(db1, { id: "r1", validity: "supported_in_context", tags: ["a"], createdAt: 1000 });
    db1.exec("CREATE TABLE tag_registry (junk TEXT);");
    db1.close();

    const before1 = shaFile(p1);
    expect(() => new SqliteScientistRepository({ dbPath: p1 })).toThrow();
    expect(shaFile(p1)).toBe(before1);
    const verify1 = new Database(p1, { readonly: true });
    try {
      expect((verify1.query("PRAGMA journal_mode;").get() as { journal_mode: string }).journal_mode.toLowerCase()).toBe(
        "delete",
      );
      expect((verify1.query("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(3);
    } finally {
      verify1.close();
    }

    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      const dir2 = makeTmp("ro-dir");
      const p2 = join(dir2, "notebook.sqlite");
      const db2 = createV3Db(p2, "DELETE");
      insertV3Rev(db2, { id: "r1", validity: "supported_in_context", tags: ["a"], createdAt: 1000 });
      db2.close();
      const before2 = shaFile(p2);
      chmodSync(dir2, 0o500);
      try {
        expect(() => new SqliteScientistRepository({ dbPath: p2 })).toThrow();
        expect(shaFile(p2)).toBe(before2);
        const files = readdirSync(dir2).filter((f) => f.includes(".pre-v4-"));
        expect(files).toEqual([]);
      } finally {
        chmodSync(dir2, 0o700);
      }
    }
  });

  test("N1-INT-04 uncheckpointed WAL v3 database migrates all rows and backup retains all v3 rows", () => {
    const dir = makeTmp("wal-live");
    const dbPath = join(dir, "notebook.sqlite");
    const db = createV3Db(dbPath, "WAL");
    insertV3Rev(db, { id: "main-1", validity: "supported_in_context", tags: ["MainTag"], createdAt: 1000 });
    insertV3Rev(db, { id: "main-2", validity: "proposed", tags: ["PropTag"], createdAt: 1001 });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    // Hold a reader open so the subsequent commits stay in -wal instead of auto-checkpointing on close.
    const reader = new Database(dbPath, { readonly: true });
    reader.exec("BEGIN;");
    reader.query("SELECT COUNT(*) FROM note_revisions").get();
    insertV3Rev(db, { id: "wal-3", validity: "supported_in_context", tags: ["WalTag"], createdAt: 1002 });
    insertV3Rev(db, { id: "wal-4", parent: "main-2", validity: "disputed", tags: ["WalTag"], createdAt: 1003 });
    db.close();

    expect(existsSync(`${dbPath}-wal`)).toBe(true);
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

    // Keep the readonly reader open across the migrator open so SQLite does not auto-checkpoint -wal before migration runs.
    reader.exec("ROLLBACK;");
    const migrator = new SqliteScientistRepository({ dbPath });
    reader.close();
    expect(migrator.getSchemaVersion()).toBe(4);
    expect(migrator.getRevision("main-1")?.trustTier).toBe("confirmed");
    expect(migrator.getRevision("main-2")?.trustTier).toBe("proposal");
    expect(migrator.getRevision("wal-3")?.trustTier).toBe("confirmed");
    expect(migrator.getRevision("wal-4")?.trustTier).toBe("proposal");
    migrator.close();

    const bakFiles = readdirSync(dir).filter((f) => f.startsWith(`${basename(dbPath)}.pre-v4-`));
    const bakMain = bakFiles.find((f) => !f.endsWith("-wal") && !f.endsWith("-shm"))!;
    expect(bakMain).toBeTruthy();
    const bakDb = new Database(join(dir, bakMain), { readonly: true });
    try {
      expect((bakDb.query("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(3);
      expect((bakDb.query("SELECT COUNT(*) AS n FROM note_revisions").get() as { n: number }).n).toBe(4);
    } finally {
      bakDb.close();
    }
  });

  test("N1-INT-05 concurrent multi-process open of v3 DB migrates once with exactly one backup", async () => {
    const dir = makeTmp("conc");
    const dbPath = join(dir, "notebook.sqlite");
    const db = createV3Db(dbPath, "WAL");
    db.exec("BEGIN;");
    for (let i = 0; i < 250; i += 1) {
      insertV3Rev(db, {
        id: `c-${i}`,
        validity: i % 3 === 0 ? "proposed" : "supported_in_context",
        tags: [`t${i % 10}`, "shared"],
        createdAt: 1000 + i,
      });
    }
    db.exec("COMMIT;");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.close();

    const repoUrl = pathToFileURL(join(LS_DIR, "store/sqlite-repository.ts")).href;
    const script = `const m = await import(${JSON.stringify(repoUrl)}); const r = new m.SqliteScientistRepository({ dbPath: ${JSON.stringify(dbPath)}, busyTimeoutMs: 2000, maxBusyRetries: 10 }); const v = r.getSchemaVersion(); r.close(); process.stdout.write(String(v));`;
    const procs = Array.from({ length: 4 }, () =>
      Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" }),
    );
    const results = await Promise.all(
      procs.map(async (p) => ({
        code: await p.exited,
        stdout: await new Response(p.stdout).text(),
        stderr: await new Response(p.stderr).text(),
      })),
    );
    for (const r of results) {
      expect([r.code, r.stdout, r.stderr]).toEqual([0, "4", ""]);
    }

    const mainBackups = readdirSync(dir).filter(
      (f) => f.startsWith(`${basename(dbPath)}.pre-v4-`) && !f.endsWith("-wal") && !f.endsWith("-shm"),
    );
    expect(mainBackups.length).toBe(1);

    const verify = new Database(dbPath, { readonly: true });
    try {
      expect((verify.query("PRAGMA integrity_check;").get() as { integrity_check: string }).integrity_check).toBe("ok");
      expect((verify.query("SELECT COUNT(*) AS n FROM note_revisions").get() as { n: number }).n).toBe(250);
      expect((verify.query("SELECT COUNT(*) AS n FROM tag_registry").get() as { n: number }).n).toBe(11);
    } finally {
      verify.close();
    }
  });

  test("N1-INT-06 workspace-level openers report storage_unavailable and preserve bytes when v3 migration fails", () => {
    const dir = makeTmp("ws-fail");
    const ws = join(dir, "ws");
    const lsHome = join(dir, "lsh");
    const h = withLearningStorage({ root: lsHome, forbiddenRoots: [] }, () =>
      openWorkspaceKernel(ws, { principal: "owner" }),
    );
    const dbPath = h.repo.dbPath;
    h.close();

    // Downgrade to v3 and sabotage tag_registry so migration fails inside transaction.
    const raw = new Database(dbPath);
    raw.exec("BEGIN;");
    raw.exec("DROP TABLE note_revisions;");
    raw.exec(MINIMAL_V3_DDL.match(/CREATE TABLE IF NOT EXISTS note_revisions \([\s\S]*?\n\);/)![0]!);
    insertV3Rev(raw, { id: "ws-r1", validity: "supported_in_context", tags: ["ws"], createdAt: 1000 });
    for (const t of [
      "tag_registry",
      "tag_aliases",
      "revision_tags",
      "note_links",
      "note_corrections",
      "raw_items",
      "consolidation_runs",
      "note_usage",
    ]) {
      raw.exec(`DROP TABLE IF EXISTS ${t};`);
    }
    raw.exec("CREATE TABLE tag_registry (junk TEXT);");
    raw.exec("DELETE FROM schema_migrations WHERE version > 3;");
    raw.exec("COMMIT;");
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    raw.close();

    const before = shaFile(dbPath);
    const insp = withLearningStorage({ root: lsHome, forbiddenRoots: [] }, () =>
      inspectWorkspaceNotebook(ws, { nowMs: 2_000 }),
    );
    expect(insp.status).toBe("unavailable");
    if (insp.status === "unavailable") {
      expect(insp.reason).toBe("storage_unavailable");
    }
    expect(shaFile(dbPath)).toBe(before);

    const ro = withLearningStorage({ root: lsHome, forbiddenRoots: [] }, () =>
      openAuthorizedWorkspaceKernelReadOnly(ws, { nowMs: 2_000 }),
    );
    expect(ro.status).toBe("unavailable");
    if (ro.status === "unavailable") {
      expect(ro.reason).toBe("storage_unavailable");
    }
    expect(shaFile(dbPath)).toBe(before);
  });

  test("N1-INT-07 Node runtime loads new core modules and migrates v3 -> v4 cleanly via node:sqlite", () => {
    const dir = makeTmp("node");
    const dbPath = join(dir, "notebook.sqlite");
    const db = createV3Db(dbPath, "WAL");
    insertV3Rev(db, { id: "n1", validity: "supported_in_context", tags: ["NodeTag", "  nodetag  "], createdAt: 1000 });
    insertV3Rev(db, { id: "n2", parent: "n1", validity: "disputed", tags: ["OnlyN2"], createdAt: 1001 });
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.close();

    const hashUrl = pathToFileURL(join(LS_DIR, "core/content-hash.ts")).href;
    const tierUrl = pathToFileURL(join(LS_DIR, "core/trust-tier.ts")).href;
    const repoUrl = pathToFileURL(join(LS_DIR, "store/sqlite-repository.ts")).href;
    const code = [
      `const h = await import(${JSON.stringify(hashUrl)});`,
      `const t = await import(${JSON.stringify(tierUrl)});`,
      `const r = await import(${JSON.stringify(repoUrl)});`,
      `const repo = new r.SqliteScientistRepository({ dbPath: ${JSON.stringify(dbPath)} });`,
      `const v = repo.getSchemaVersion();`,
      `const r1 = repo.getRevision("n1");`,
      `const r2 = repo.getRevision("n2");`,
      `const erased = repo.eraseRevision({ revisionId: "n2", projectNamespace: "proj-int", erasureMarker: "erased", nowMs: 2000 });`,
      `repo.close();`,
      `process.stdout.write(JSON.stringify({ v, t1: r1?.trustTier, t2: r2?.trustTier, hashOk: typeof r1?.contentHash === "string" && r1.contentHash.startsWith("sha256:"), erased: erased.erased, tierOk: t.isTrustTier("confirmed"), norm: h.normalizeTag("  NodeTag ") }));`,
    ].join("\n");

    const res = spawnSync("node", ["--experimental-strip-types", "--no-warnings", "-e", code], {
      encoding: "utf8",
    });
    expect([res.status, res.stderr]).toEqual([0, ""]);
    expect(JSON.parse(res.stdout)).toEqual({
      v: 4,
      t1: "confirmed",
      t2: "confirmed",
      hashOk: true,
      erased: true,
      tierOk: true,
      norm: "nodetag",
    });
  });
});
