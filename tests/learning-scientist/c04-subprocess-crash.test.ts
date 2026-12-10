import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SimulatedHostAdapter } from "../../src/learning-scientist/host/adapter-seam.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  type WorkspaceCoordinates,
} from "../../src/learning-scientist/store/types.ts";
import { countCanaryOccurrencesOnDisk } from "./helpers.ts";

describe("C04 real OS subprocess interruption & cross-process continuation", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  test("abrupt child-process termination leaves SQLite WAL consistent, hides raw canary from disk, preserves replacement mask until replay, and allows same-name adapter continuation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "learning-scientist-subproc-"));
    dirs.push(dir);
    const dbPath = join(dir, "vault", "scientist.sqlite");
    const rawCanary = "SUBPROC_RAW_CANARY_NEVER_ON_DISK_90210";
    const replacementText = "Updated across crash: group by order_id + line_number.";
    const workerPath = fileURLToPath(new URL("./fixtures/crash-worker.ts", import.meta.url));

    // Spawn a real separate OS process that writes to SQLite WAL and exits abruptly with code 137!
    const child = Bun.spawn({
      cmd: [process.execPath, workerPath, dbPath, rawCanary, replacementText],
      stdout: "pipe",
      stderr: "pipe",
    });

    const [exitCode, stdoutText, stderrText] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderrText).toBe("");
    expect(exitCode).toBe(137);

    const meta = JSON.parse(stdoutText) as {
      coords: WorkspaceCoordinates;
      firstDeliveryId: string;
      baseRevisionId: string;
    };

    // 1) Raw transient text from the crashed child process appears ZERO times in .db / -wal / -shm!
    expect(countCanaryOccurrencesOnDisk(dbPath, rawCanary)).toBe(0);
    expect(countCanaryOccurrencesOnDisk(dbPath, replacementText)).toBe(0);

    // 2) Open brand-new repository, kernel, and SAME-NAME adapter ("codex-cli") in the parent process!
    const repo = new SqliteScientistRepository({ dbPath });
    try {
      const kernel = new ScientistKernel({ repository: repo });
      const adapter = new SimulatedHostAdapter(kernel, {
        adapterId: "codex-cli",
        authenticatedPrincipal: "local-owner",
        declaredCapability: "compose",
        destination: "codex-local",
      });

      // 3) Before replay: same-name adapter compiles cleanly (NO delivery_id PK collision!),
      //    old superseded decision stays MASKED, and BOTH gaps (unrecoverable seq 2 + pending replay seq 3) are exposed!
      const preReplay = adapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords: meta.coords,
        grantId: "grant-subproc-1",
        input: "Continue after sudden process termination.",
        tags: ["import"],
        budgetBytes: 8_000,
      });
      expect(preReplay.status).toBe("ready");
      if (preReplay.status !== "ready") throw new Error("unexpected");
      expect(preReplay.deliveryId).not.toBe(meta.firstDeliveryId);
      expect(preReplay.recoveryRequired).toBe(true);
      expect(preReplay.maskedRevisionIds).toEqual([meta.baseRevisionId]);
      expect(preReplay.payload.history).toEqual([]); // Old decision NEVER silently resurrects!
      expect(preReplay.payload.coverageGaps.map((g) => g.kind)).toEqual([
        "unrecoverable_crash_gap",
        "pending_replay_recovery",
      ]);

      // Both pre-crash and post-crash delivery receipts exist and are traceable!
      expect(repo.listDeliveryReceipts(meta.coords)).toHaveLength(2);

      // 4) Replay authorized replacement from exact locator -> pending_replay_recovery clears, correction enters pending!
      const replayed = kernel.replayRecoveredEvent({
        coords: meta.coords,
        principal: "local-owner",
        grantId: "grant-subproc-1",
        eventId: "evt-sub-replace",
        text: replacementText,
        replayLocator: { exactLocator: "session://sub/msg-3", sourceVersion: "v1" },
      });
      expect(replayed.status).toBe("replayed");

      const postReplay = adapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords: meta.coords,
        grantId: "grant-subproc-1",
        input: "Continue with recovered correction.",
        tags: ["import"],
        budgetBytes: 8_000,
      });
      expect(postReplay.status).toBe("ready");
      if (postReplay.status !== "ready") throw new Error("unexpected");
      expect(postReplay.maskedRevisionIds).toEqual([meta.baseRevisionId]);
      expect(postReplay.payload.pending.map((p) => p.text)).toEqual([replacementText]);
      // Only the genuinely lost RAM-only seq 2 remains as an unrecoverable_crash_gap!
      expect(postReplay.payload.coverageGaps.map((g) => g.kind)).toEqual(["unrecoverable_crash_gap"]);
    } finally {
      repo.close();
    }
  });
});
