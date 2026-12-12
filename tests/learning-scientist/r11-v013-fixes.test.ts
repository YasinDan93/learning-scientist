// Cross-platform regression tests for v0.1.3 fixes (in-memory pending sequence sync,
// post-commit settle return safety, head-aligned replay digest enforcement, optimistic capture conflict protection,
// and empty/partial sidecar lock reclaim).
// Offline, zero external model calls, uses temporary directories only, zero platform skips.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runLearningCapture } from "../../src/learning-scientist/host/learning-session.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import {
  m2SidecarPath,
  mutateM2SidecarLocked,
  SidecarLockTimeoutError,
} from "../../src/learning-scientist/session/sidecar.ts";
import { openWorkspaceKernel } from "../../src/learning-scientist/session/workspace-store.ts";
import { PROTOCOL_SCHEMA_VERSION, syncCanonicalSha256 } from "../../src/learning-scientist/store/types.ts";

const NOW = Date.now();
const tempDirs: string[] = [];

function removeDirWithRetry(dir: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      if (attempt === 4) return;
      const waitUntil = Date.now() + 25 * (attempt + 1);
      while (Date.now() < waitUntil) {
        // Brief sync pause for Windows file-handle teardown.
      }
    }
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    removeDirWithRetry(tempDirs.pop()!);
  }
});

function makeTempDir(tag: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `ls-v013-${tag}-`)));
  tempDirs.push(dir);
  return dir;
}

function makeKernelEnv(tag: string) {
  const workspace = makeTempDir(tag);
  const decide = (suffix: string) =>
    createTrustedHostCapabilities({
      workspace,
      authenticatedPrincipal: "owner",
      now: () => NOW,
    }).userTurn.recordUserDecision({
      eventId: `ev-dec-${suffix}`,
      claimKey: `rule.${suffix}`,
      summary: `Confirmed rule ${suffix}.`,
      conditions: "Always applies in this repository.",
    });
  expect(decide("seed").accepted).toBe(true);
  const handle = openWorkspaceKernel(workspace, { requireExistingGrant: true });

  const ingest = (h: typeof handle, eventId: string) =>
    h.kernel.ingest({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords: h.coords,
      principal: h.grant.principal,
      grantId: h.grant.grantId,
      eventId,
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: `Observation ${eventId}`,
      observedAt: NOW,
      scopedClaimKey: null,
      baseRevisionId: null,
      replayLocator: { exactLocator: `host-event://${eventId}`, sourceVersion: "v1" },
    });

  const durableMeta = (h: typeof handle, eventId: string) =>
    h.repo.listIngestedMeta(h.coords).find((m) => m.eventId === eventId);

  return { workspace, decide, handle, ingest, durableMeta };
}

describe("v0.1.3 fixes", () => {
  test("re-ingesting a renumbered in-flight event returns its durable sequence", () => {
    const env = makeKernelEnv("dup-seq");
    try {
      const first = env.ingest(env.handle, "ev-inflight-1");
      expect(first.status).toBe("accepted");
      if (first.status !== "accepted") return;

      expect(env.decide("concurrent").accepted).toBe(true);
      const durable = env.durableMeta(env.handle, "ev-inflight-1");
      expect(durable).toBeDefined();
      expect(durable!.state).toBe("pending");
      expect(durable!.sequence).toBeGreaterThan(first.event.sequence);

      const again = env.ingest(env.handle, "ev-inflight-1");
      expect(again.status).toBe("duplicate");
      if (again.status !== "duplicate") return;
      expect(again.event.sequence).toBe(durable!.sequence);

      const ramEntry = env.handle.kernel.pendingBuffer
        .list(env.handle.coords)
        .find((e) => e.eventId === "ev-inflight-1");
      expect(ramEntry?.sequence).toBe(durable!.sequence);
    } finally {
      env.handle.close();
    }
  });

  test("recovery inspection, compile read views, and settleWithRetry sync in-memory sequences without resurrecting settled events", () => {
    const env = makeKernelEnv("recovery-sync");
    try {
      const first = env.ingest(env.handle, "ev-inflight-2");
      expect(first.status).toBe("accepted");
      if (first.status !== "accepted") return;

      expect(env.decide("interleaver").accepted).toBe(true);
      const durable = env.durableMeta(env.handle, "ev-inflight-2")!;
      expect(durable.state).toBe("pending");
      expect(durable.sequence).not.toBe(first.event.sequence);

      const liveRecovery = env.handle.kernel.inspectRecoveryStatus({
        coords: env.handle.coords,
        principal: env.handle.grant.principal,
        grantId: env.handle.grant.grantId,
      });
      expect(liveRecovery.status).toBe("ok");
      if (liveRecovery.status === "ok") {
        expect(liveRecovery.coverageGaps).toEqual([]);
        expect(liveRecovery.recoverableStubs).toEqual([]);
        expect(liveRecovery.unrecoverableEvents).toEqual([]);
      }

      const compiled = env.handle.kernel.compile({
        coords: env.handle.coords,
        principal: env.handle.grant.principal,
        grantId: env.handle.grant.grantId,
        input: "Check pending event visibility",
        tags: [],
        budgetBytes: 32_768,
      });
      expect(compiled.status).toBe("ready");
      if (compiled.status === "ready") {
        expect(compiled.recoveryRequired).toBe(false);
        expect(compiled.payload.coverageGaps).toEqual([]);
        const pendingItem = compiled.payload.pending.find((p) => p.eventId === "ev-inflight-2");
        expect(pendingItem?.sequence).toBe(durable.sequence);
      }

      const fresh = openWorkspaceKernel(env.workspace, { requireExistingGrant: true });
      try {
        const freshRecovery = fresh.kernel.inspectRecoveryStatus({
          coords: fresh.coords,
          principal: fresh.grant.principal,
          grantId: fresh.grant.grantId,
        });
        expect(freshRecovery.status).toBe("ok");
        if (freshRecovery.status === "ok") {
          expect(freshRecovery.coverageGaps.map((g) => g.kind)).toEqual(["pending_replay_recovery"]);
          expect(freshRecovery.coverageGaps[0]?.fromSeq).toBe(durable.sequence);
        }
      } finally {
        fresh.close();
      }

      const settled = env.handle.kernel.settleWithRetry({
        coords: env.handle.coords,
        principal: env.handle.grant.principal,
        grantId: env.handle.grant.grantId,
        expectedGrantGeneration: env.handle.grant.generation,
        buildProposal: (stream) => {
          const tail = env.handle.kernel.pendingBuffer.snapshotTail(
            env.handle.coords,
            stream.contiguousCursor,
          );
          if (tail.length === 0) return null;
          return {
            commitId: "commit-v013-retry",
            writerId: "v013-test",
            dispositions: tail.map((e) => ({
              eventId: e.eventId,
              sequence: e.sequence,
              kind: "discarded_noise" as const,
            })),
            eventPayloadDigests: Object.fromEntries(tail.map((e) => [e.eventId, e.payloadDigest])),
            newRevisions: [],
            newLifecycles: [],
            newEvidenceEdges: [],
          };
        },
      });
      expect(settled.status).toBe("published");
      expect(env.handle.kernel.pendingBuffer.list(env.handle.coords)).toEqual([]);

      // Re-checking recovery must never resurrect already-settled events back into RAM.
      const afterRecovery = env.handle.kernel.inspectRecoveryStatus({
        coords: env.handle.coords,
        principal: env.handle.grant.principal,
        grantId: env.handle.grant.grantId,
      });
      expect(afterRecovery.status).toBe("ok");
      expect(env.handle.kernel.pendingBuffer.list(env.handle.coords)).toEqual([]);
    } finally {
      env.handle.close();
    }
  });

  test("head-aligned settle replay requires matching event payload digests while default settle remains lenient", () => {
    const env = makeKernelEnv("replay-digest");
    try {
      const ing = env.ingest(env.handle, "ev-replay-1");
      expect(ing.status).toBe("accepted");
      if (ing.status !== "accepted") return;

      const makeCommit = (
        commitId: string,
        opts: { align?: boolean; digests: Readonly<Record<string, string>>; payloadDigestOverride?: string },
      ) => {
        const stream = env.handle.repo.getStreamEpoch(env.handle.coords)!;
        const dispositions = [
          {
            eventId: "ev-replay-1",
            sequence: ing.event.sequence,
            kind: "discarded_noise" as const,
          },
        ];
        return env.handle.kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords: env.handle.coords,
          principal: env.handle.grant.principal,
          grantId: env.handle.grant.grantId,
          expectedGrantGeneration: env.handle.grant.generation,
          expectedSnapshotRevision: stream.snapshotRevision,
          commitId,
          writerId: "v013-replay-test",
          payloadDigest:
            opts.payloadDigestOverride ??
            syncCanonicalSha256({ commitId, dispositions, newRevisions: [], newEvidenceEdges: [] }),
          dispositions,
          eventPayloadDigests: opts.digests,
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: NOW,
          ...(opts.align ? { alignToHead: true } : {}),
        });
      };

      const firstPayloadDigest = syncCanonicalSha256({
        commitId: "c-v013-1",
        dispositions: [{ eventId: "ev-replay-1", sequence: ing.event.sequence, kind: "discarded_noise" }],
        newRevisions: [],
        newEvidenceEdges: [],
      });
      const first = makeCommit("c-v013-1", {
        align: true,
        digests: { "ev-replay-1": ing.event.payloadDigest },
        payloadDigestOverride: firstPayloadDigest,
      });
      expect(first.status).toBe("published");

      const validReplay = makeCommit("c-v013-2", {
        align: true,
        digests: { "ev-replay-1": ing.event.payloadDigest },
      });
      expect(validReplay.status).toBe("already_applied");

      const sameCommitMissingDigest = makeCommit("c-v013-1", {
        align: true,
        digests: {},
        payloadDigestOverride: firstPayloadDigest,
      });
      expect(sameCommitMissingDigest.status).toBe("conflict");
      if (sameCommitMissingDigest.status === "conflict") {
        expect(sameCommitMissingDigest.reason).toBe("event_id_payload_mismatch");
      }

      const missingDigest = makeCommit("c-v013-3", { align: true, digests: {} });
      expect(missingDigest.status).toBe("conflict");
      if (missingDigest.status === "conflict") {
        expect(missingDigest.reason).toBe("event_id_payload_mismatch");
      }

      const wrongDigest = makeCommit("c-v013-4", {
        align: true,
        digests: { "ev-replay-1": "wrong-digest" },
      });
      expect(wrongDigest.status).toBe("conflict");
      if (wrongDigest.status === "conflict") {
        expect(wrongDigest.reason).toBe("event_id_payload_mismatch");
      }

      const defaultLenient = makeCommit("c-v013-5", { digests: {} });
      expect(defaultLenient.status).toBe("already_applied");
    } finally {
      env.handle.close();
    }
  });

  test("empty and half-written sidecar lock files are reclaimed immediately while live-PID locks are never stolen", () => {
    const workspace = makeTempDir("sidecar-lock");
    mutateM2SidecarLocked(workspace, (s) => ({ nextState: s, result: null }));
    const lockPath = join(dirname(m2SidecarPath(workspace)), "m2-state.lock");

    for (const broken of ["", '{"pid":', "null", "[]"]) {
      writeFileSync(lockPath, broken);
      const startedAt = Date.now();
      const out = mutateM2SidecarLocked(workspace, (s) => ({ nextState: s, result: "ok" }), {
        timeoutMs: 5_000,
      });
      expect(out).toBe("ok");
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(existsSync(lockPath)).toBe(false);
    }

    const livePayload = JSON.stringify({ pid: process.pid, acquiredAt: Date.now(), nonce: "live-owner" });
    writeFileSync(lockPath, livePayload);
    expect(() =>
      mutateM2SidecarLocked(workspace, (s) => ({ nextState: s, result: "stolen" }), {
        timeoutMs: 250,
      }),
    ).toThrow(SidecarLockTimeoutError);
    expect(readFileSync(lockPath, "utf8")).toBe(livePayload);

    const noPidPayload = JSON.stringify({ acquiredAt: Date.now(), nonce: "missing-pid" });
    writeFileSync(lockPath, noPidPayload);
    expect(() =>
      mutateM2SidecarLocked(workspace, (s) => ({ nextState: s, result: "early" }), {
        timeoutMs: 200,
        staleLockMs: 60_000,
      }),
    ).toThrow(SidecarLockTimeoutError);
    expect(readFileSync(lockPath, "utf8")).toBe(noPidPayload);
  });

  test("kernel.settle returns published without throwing even if a post-commit metadata read would fail", () => {
    const env = makeKernelEnv("settle-no-post-read");
    try {
      const ing = env.ingest(env.handle, "ev-settle-post-read");
      expect(ing.status).toBe("accepted");
      if (ing.status !== "accepted") return;

      const origCommit = env.handle.repo.commitSettlement.bind(env.handle.repo);
      const origListMeta = env.handle.repo.listIngestedMeta.bind(env.handle.repo);
      let postCommitArmed = false;

      (env.handle.repo as { commitSettlement: typeof origCommit }).commitSettlement = (req) => {
        const res = origCommit(req);
        postCommitArmed = true;
        return res;
      };
      (env.handle.repo as { listIngestedMeta: typeof origListMeta }).listIngestedMeta = (coords) => {
        if (postCommitArmed) {
          postCommitArmed = false;
          throw new Error("simulated post-commit metadata I/O failure");
        }
        return origListMeta(coords);
      };

      const stream = env.handle.repo.getStreamEpoch(env.handle.coords)!;
      const dispositions = [
        {
          eventId: "ev-settle-post-read",
          sequence: ing.event.sequence,
          kind: "discarded_noise" as const,
        },
      ];
      const settled = env.handle.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords: env.handle.coords,
        principal: env.handle.grant.principal,
        grantId: env.handle.grant.grantId,
        expectedGrantGeneration: env.handle.grant.generation,
        expectedSnapshotRevision: stream.snapshotRevision,
        commitId: "commit-post-read-safe",
        writerId: "v013-test",
        payloadDigest: syncCanonicalSha256({
          commitId: "commit-post-read-safe",
          dispositions,
          newRevisions: [],
          newEvidenceEdges: [],
        }),
        dispositions,
        eventPayloadDigests: { "ev-settle-post-read": ing.event.payloadDigest },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: NOW,
        alignToHead: true,
      });

      expect(settled.status).toBe("published");
      expect(postCommitArmed).toBe(true);
      expect(origListMeta(env.handle.coords).find((m) => m.eventId === "ev-settle-post-read")?.state).toBe(
        "settled",
      );
    } finally {
      env.handle.close();
    }
  });

  test("overlapping capture refuses the second commit to preserve snapshot conflict checks and succeeds on retry", () => {
    const workspace = makeTempDir("capture-overlap");
    const runCap = (eventId: string, text: string) =>
      runLearningCapture({
        workspace,
        messages: [{ eventId, role: "user", text }],
      });
    const outerText = "This gearbox has 4 steps per cycle. The measured total for 2 cycles was 8 steps.";
    const innerText = "This rotor has 6 blades per hub. The measured total for 2 hubs was 12 blades.";

    const origSettle = ScientistKernel.prototype.settle;
    let injected = false;
    let innerError = "";
    ScientistKernel.prototype.settle = function (this: ScientistKernel, req) {
      if (!injected) {
        injected = true;
        try {
          runCap("ev-cap-inner", innerText);
        } catch (err: unknown) {
          innerError = err instanceof Error ? err.message : String(err);
        }
      }
      return origSettle.call(this, req);
    };
    try {
      expect(() => runCap("ev-cap-outer", outerText)).not.toThrow();
    } finally {
      ScientistKernel.prototype.settle = origSettle;
    }

    expect(innerError).toContain("Settlement failed");
    expect(() => runCap("ev-cap-inner", innerText)).not.toThrow();
  });

  test("head-aligned settle of one in-flight event keeps another uncommitted in-memory event intact for recovery and later settlement", () => {
    const env = makeKernelEnv("partial-head-align");
    try {
      const noLocatorIngest = env.handle.kernel.ingest({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords: env.handle.coords,
        principal: env.handle.grant.principal,
        grantId: env.handle.grant.grantId,
        eventId: "ev-first-ram-only",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Observation without replay locator",
        observedAt: NOW,
        scopedClaimKey: null,
        baseRevisionId: null,
      });
      expect(noLocatorIngest.status).toBe("accepted");
      if (noLocatorIngest.status !== "accepted") return;

      const secondIngest = env.ingest(env.handle, "ev-second-settled-first");
      expect(secondIngest.status).toBe("accepted");
      if (secondIngest.status !== "accepted") return;

      const settleEvent = (eventId: string, sequence: number, payloadDigest: string, commitId: string) => {
        const stream = env.handle.repo.getStreamEpoch(env.handle.coords)!;
        const dispositions = [{ eventId, sequence, kind: "discarded_noise" as const }];
        return env.handle.kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords: env.handle.coords,
          principal: env.handle.grant.principal,
          grantId: env.handle.grant.grantId,
          expectedGrantGeneration: env.handle.grant.generation,
          expectedSnapshotRevision: stream.snapshotRevision,
          commitId,
          writerId: "v013-x01-test",
          payloadDigest: syncCanonicalSha256({
            commitId,
            dispositions,
            newRevisions: [],
            newEvidenceEdges: [],
          }),
          dispositions,
          eventPayloadDigests: { [eventId]: payloadDigest },
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: NOW,
          alignToHead: true,
        });
      };

      const settleSecond = settleEvent(
        "ev-second-settled-first",
        secondIngest.event.sequence,
        secondIngest.event.payloadDigest,
        "commit-x01-b",
      );
      expect(settleSecond.status).toBe("published");

      const recovery = env.handle.kernel.inspectRecoveryStatus({
        coords: env.handle.coords,
        principal: env.handle.grant.principal,
        grantId: env.handle.grant.grantId,
      });
      expect(recovery.status).toBe("ok");
      if (recovery.status === "ok") {
        expect(recovery.coverageGaps).toEqual([]);
        expect(recovery.unrecoverableEvents).toEqual([]);
      }

      const durableFirst = env.durableMeta(env.handle, "ev-first-ram-only")!;
      expect(durableFirst.state).toBe("pending");
      expect(durableFirst.sequence).toBeGreaterThan(noLocatorIngest.event.sequence);

      const compiled = env.handle.kernel.compile({
        coords: env.handle.coords,
        principal: env.handle.grant.principal,
        grantId: env.handle.grant.grantId,
        input: "Verify remaining pending event",
        tags: [],
        budgetBytes: 32_768,
      });
      expect(compiled.status).toBe("ready");
      if (compiled.status === "ready") {
        expect(compiled.recoveryRequired).toBe(false);
        expect(compiled.payload.pending.map((p) => [p.eventId, p.sequence])).toEqual([
          ["ev-first-ram-only", durableFirst.sequence],
        ]);
      }

      const settleFirst = settleEvent(
        "ev-first-ram-only",
        durableFirst.sequence,
        noLocatorIngest.event.payloadDigest,
        "commit-x01-a",
      );
      expect(settleFirst.status).toBe("published");
      expect(env.handle.repo.listIngestedMeta(env.handle.coords).filter((m) => m.state === "pending")).toEqual([]);
      expect(env.handle.kernel.pendingBuffer.list(env.handle.coords)).toEqual([]);
    } finally {
      env.handle.close();
    }
  });
});
