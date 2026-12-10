import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SqliteScientistRepository } from "../store/sqlite-repository.ts";
import { managementPath } from "../session/sidecar.ts";
import {
  LocalNoteManager,
  type LocalManagementAction,
  type ManagedNoteStateEntry,
} from "./local-manager.ts";

export interface ManagementWebRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: string;
}

export interface ManagementWebResponse {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

export interface UnifiedManagedRevision {
  readonly id: string;
  readonly value: string;
  readonly source: "management" | "notebook_sqlite";
  readonly claimKey?: string;
  readonly kind?: string;
  readonly validity?: string;
  readonly conditions?: string;
  readonly applicability?: string;
  readonly detail?: string;
  readonly pinned?: boolean;
  readonly exposure?: string;
}

function notebookSqlitePathFromManagement(storagePath: string): string {
  return join(dirname(resolve(storagePath)), "notebook.sqlite");
}

function notebookSqliteHasRevisionId(storagePath: string, revisionId: string): boolean {
  const dbPath = notebookSqlitePathFromManagement(storagePath);
  if (!existsSync(dbPath)) return false;
  const repo = new SqliteScientistRepository({ dbPath });
  try {
    return repo.getRevision(revisionId) !== null || repo.getLifecycle(revisionId) !== null;
  } finally {
    repo.close();
  }
}

function listAllRevisionIdsFromNotebookSqlite(storagePath: string): ReadonlySet<string> {
  const dbPath = notebookSqlitePathFromManagement(storagePath);
  if (!existsSync(dbPath)) return new Set();
  const repo = new SqliteScientistRepository({ dbPath });
  try {
    return new Set(repo.listAllRevisionIds());
  } finally {
    repo.close();
  }
}

function inspectFromNotebookSqlite(
  storagePath: string,
  revisionId: string,
): UnifiedManagedRevision | null {
  const dbPath = notebookSqlitePathFromManagement(storagePath);
  if (!existsSync(dbPath)) return null;
  const repo = new SqliteScientistRepository({ dbPath });
  try {
    const rev = repo.getRevision(revisionId);
    const lc = repo.getLifecycle(revisionId);
    if (!rev || !lc || lc.retentionState === "erased" || lc.retentionState === "revoked") {
      return null;
    }
    if (!repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, Date.now())) {
      return null;
    }
    return {
      id: rev.revisionId,
      value: rev.effectiveContent.summary,
      source: "notebook_sqlite",
      claimKey: rev.claimKey,
      kind: rev.kind,
      validity: rev.validity,
      conditions: rev.effectiveContent.conditions,
      applicability: rev.applicability,
      detail: rev.effectiveContent.detail,
      pinned: Boolean(lc.pinned),
      exposure: lc.exposure,
    };
  } finally {
    repo.close();
  }
}

function listActiveRevisionsFromNotebookSqlite(storagePath: string): readonly UnifiedManagedRevision[] {
  const dbPath = notebookSqlitePathFromManagement(storagePath);
  if (!existsSync(dbPath)) return [];
  const repo = new SqliteScientistRepository({ dbPath });
  try {
    // Query active revision IDs cleanly via SQLite repository's public lookup APIs.
    const out: UnifiedManagedRevision[] = [];
    // Use openSqliteDatabase read-only listing of non-erased revision IDs and inspect through repo!
    const activeIds = repo.listActiveRevisionIds();
    const nowMs = Date.now();
    for (const id of activeIds) {
      const rev = repo.getRevision(id);
      const lc = repo.getLifecycle(id);
      if (!rev || !lc || lc.retentionState !== "active") continue;
      if (!repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs)) continue;
      out.push({
        id: rev.revisionId,
        value: rev.effectiveContent.summary,
        source: "notebook_sqlite",
        claimKey: rev.claimKey,
        kind: rev.kind,
        validity: rev.validity,
        conditions: rev.effectiveContent.conditions,
        applicability: rev.applicability,
        detail: rev.effectiveContent.detail,
        pinned: Boolean(lc.pinned),
        exposure: lc.exposure,
      });
    }
    return out;
  } finally {
    repo.close();
  }
}

function applyNotebookSqliteAction(
  storagePath: string,
  action: LocalManagementAction,
): { readonly handled: boolean; readonly ok: boolean; readonly revisionId?: string; readonly reason?: string } {
  const dbPath = notebookSqlitePathFromManagement(storagePath);
  if (!existsSync(dbPath)) return { handled: false, ok: false };
  const repo = new SqliteScientistRepository({ dbPath });
  try {
    const nowMs = Date.now();
    if (action.kind === "erase" && action.target) {
      const rev = repo.getRevision(action.target);
      if (!rev) return { handled: false, ok: false };
      const erased = repo.eraseRevision({
        projectNamespace: rev.projectNamespace,
        revisionId: rev.revisionId,
        erasureMarker: `web-erase-${nowMs}`,
        nowMs,
      });
      return { handled: true, ok: erased.erased, reason: erased.erased ? undefined : "erase_failed" };
    }
    if (action.kind === "pin" || action.kind === "unpin") {
      const activeIds = repo.listActiveRevisionIds();
      let targetId: string | undefined;
      if (action.kind === "unpin") {
        targetId =
          activeIds.find((id) => Boolean(repo.getLifecycle(id)?.pinned)) ??
          activeIds[0];
      } else {
        targetId = activeIds[0];
      }
      if (!targetId) return { handled: false, ok: false };
      const updated = repo.setPinned(targetId, action.kind === "pin", nowMs);
      return { handled: true, ok: updated, revisionId: targetId };
    }
    if (action.kind === "revert") {
      const targetRev = repo.getRevision(action.target);
      if (!targetRev) return { handled: false, ok: false };
      const lc = repo.getLifecycle(targetRev.revisionId);
      if (!lc || lc.retentionState === "erased") {
        return { handled: true, ok: false, reason: "target_revision_unavailable_or_erased" };
      }
      const grant = repo.getGrant(targetRev.grantId);
      if (!grant) return { handled: true, ok: false, reason: "grant_missing" };
      const owningCoords = repo.findStreamCoordsForRevision(
        targetRev.projectNamespace,
        targetRev.revisionId,
      );
      const activeStreams = repo.listStreamEpochs(targetRev.projectNamespace);
      const stream =
        (owningCoords ? repo.getStreamEpoch(owningCoords) : null) ??
        activeStreams.find((s) => s.status === "active") ??
        activeStreams[0];
      if (!stream) return { handled: true, ok: false, reason: "stream_missing" };
      const latestSnap = repo.getLatestSnapshot(stream.coords);
      const currentActiveSameClaim =
        latestSnap?.revisionSet.find((id) => {
          const r = repo.getRevision(id);
          return r !== null && r.claimKey === targetRev.claimKey && r.scope === targetRev.scope;
        }) ?? targetRev.revisionId;
      const inheritedEvidenceEdges = repo
        .getEvidenceForRevision(targetRev.revisionId)
        .map((edge) => ({
          ...edge,
          edgeId: `edge-revert-${randomUUID().slice(0, 10)}`,
          targetRevisionId: action.newRevision,
          dependencyInvalidated: false,
          invalidationReason: null,
          createdAt: nowMs,
        }));
      const res = repo.revertNote({
        coords: stream.coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        targetRevisionId: currentActiveSameClaim,
        replacementRevision: {
          ...targetRev,
          revisionId: action.newRevision,
          parentRevisionId: currentActiveSameClaim,
          supersededTargetRevisionId: currentActiveSameClaim,
          createdAt: nowMs,
        },
        replacementLifecycle: {
          ...lc,
          revisionId: action.newRevision,
          retentionState: "active",
          dependencyInvalidated: false,
          invalidationReason: null,
          updatedAt: nowMs,
        },
        evidenceEdges: inheritedEvidenceEdges,
        commitId: `web-revert-${action.newRevision}-${nowMs}`,
        nowMs,
      });
      if (res.status === "reverted" || res.status === "already_applied") {
        return {
          handled: true,
          ok: true,
          revisionId: action.newRevision,
        };
      }
      return {
        handled: true,
        ok: false,
        reason: "reason" in res ? res.reason : "revert_failed",
      };
    }
    return { handled: false, ok: false };
  } finally {
    repo.close();
  }
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderManagementHtml(
  manager: LocalNoteManager,
  notebookRevs: readonly UnifiedManagedRevision[],
  focusFile?: string,
): string {
  const snap = manager.detailedSnapshot();
  const hints = focusFile ? manager.getCoChangeHints(focusFile) : [];
  const allRows: { id: string; value: string; status: string }[] = [
    ...snap.revisions.map((rev) => ({
      id: rev.id,
      value: rev.value,
      status: snap.active?.id === rev.id ? "active (management)" : "historical (management)",
    })),
    ...notebookRevs.map((rev) => ({
      id: rev.id,
      value: rev.value,
      status: `${rev.validity ?? "active"} (notebook)`,
    })),
  ];
  const rows = allRows
    .map(
      (rev) =>
        `<tr><td>${escapeHtml(rev.id)}</td><td>${escapeHtml(rev.value)}</td><td>${escapeHtml(rev.status)}</td></tr>`,
    )
    .join("");
  const hintItems = hints
    .map(
      (h) =>
        `<li>${escapeHtml(h.file)} (accepted=${h.acceptedCount}, rework=${h.reworkCount})</li>`,
    )
    .join("");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>Learning Scientist Local Management</title></head><body>',
    "<h1>Learning Scientist · On-Demand Local Management</h1>",
    `<p>Active: <strong>${escapeHtml(snap.active ? `${snap.active.id}: ${snap.active.value}` : "none")}</strong> | Pinned: ${snap.pinned} | Paused: ${snap.paused} | Learned Notebook Notes: ${notebookRevs.length}</p>`,
    "<table><thead><tr><th>Revision</th><th>Value</th><th>Status</th></tr></thead>",
    `<tbody>${rows}</tbody></table>`,
    hints.length > 0 ? `<h2>Co-Change Hints (${escapeHtml(focusFile ?? "")})</h2><ul>${hintItems}</ul>` : "",
    "</body></html>",
  ].join("\n");
}

/**
 * Pure request dispatcher for the on-demand local Web management view (4B).
 * Operates directly on BOTH `management.json` AND the workspace's durable `notebook.sqlite`,
 * so revisions produced by ordinary learning (`learning.capture`) and management actions
 * are unified under one local control surface!
 */
export function dispatchManagementWebRequest(
  storagePath: string,
  req: ManagementWebRequest,
): ManagementWebResponse {
  const url = new URL(req.path, "http://127.0.0.1");
  const reservedNotebookIds = listAllRevisionIdsFromNotebookSqlite(storagePath);
  const manager = LocalNoteManager.openDurable(storagePath, [], {
    reservedRevisionIds: reservedNotebookIds,
  });

  if (req.method === "GET" && url.pathname === "/api/health") {
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({ status: "ok", onDemandOnly: true }),
    };
  }

  if (req.method === "GET" && url.pathname === "/") {
    const focusFile = url.searchParams.get("focusFile") ?? undefined;
    const notebookRevs = listActiveRevisionsFromNotebookSqlite(storagePath);
    return {
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: renderManagementHtml(manager, notebookRevs, focusFile),
    };
  }

  if (req.method === "GET" && url.pathname === "/api/snapshot") {
    const focusFile = url.searchParams.get("focusFile") ?? undefined;
    const notebookRevs = listActiveRevisionsFromNotebookSqlite(storagePath);
    return {
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        snapshot: manager.detailedSnapshot(),
        notebookRevisions: notebookRevs,
        coChangeHints: focusFile ? manager.getCoChangeHints(focusFile) : [],
      }),
    };
  }

  if (req.method === "GET" && url.pathname === "/api/inspect") {
    const revisionId = url.searchParams.get("id") ?? "";
    const requestedSource = url.searchParams.get("source");
    const managedEntry: ManagedNoteStateEntry | null = manager.inspectRevision(revisionId);
    const notebookEntry = inspectFromNotebookSqlite(storagePath, revisionId);

    if (requestedSource === "management") {
      if (managedEntry) {
        return {
          status: 200,
          contentType: "application/json; charset=utf-8",
          body: JSON.stringify({
            ok: true,
            revision: { ...managedEntry, source: "management" },
          }),
        };
      }
      return {
        status: 404,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({ ok: false, reason: "not_found_or_erased" }),
      };
    }

    if (requestedSource === "notebook_sqlite") {
      if (notebookEntry) {
        return {
          status: 200,
          contentType: "application/json; charset=utf-8",
          body: JSON.stringify({
            ok: true,
            revision: notebookEntry,
          }),
        };
      }
      return {
        status: 404,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({ ok: false, reason: "not_found_or_erased" }),
      };
    }

    // Legacy cross-source ID collision guard: if BOTH management.json AND notebook.sqlite hold an
    // active revision under the exact same ID (e.g. from an upgraded r5 workspace), NEVER silently
    // pick one — return explicit 409 disambiguation carrying both candidates!
    if (managedEntry && notebookEntry) {
      return {
        status: 409,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          ok: false,
          reason: "ambiguous_revision_id_across_sources",
          revisionId,
          candidates: [{ ...managedEntry, source: "management" }, notebookEntry],
        }),
      };
    }

    if (managedEntry) {
      return {
        status: 200,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          ok: true,
          revision: { ...managedEntry, source: "management" },
        }),
      };
    }
    if (notebookEntry) {
      return {
        status: 200,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          ok: true,
          revision: notebookEntry,
        }),
      };
    }
    return {
      status: 404,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({ ok: false, reason: "not_found_or_erased" }),
    };
  }

  if (req.method === "POST" && url.pathname === "/api/action") {
    let parsed: {
      readonly action?: LocalManagementAction & { readonly source?: "management" | "notebook_sqlite" };
      readonly source?: "management" | "notebook_sqlite";
    };
    try {
      parsed = JSON.parse(req.body ?? "{}") as {
        readonly action?: LocalManagementAction & { readonly source?: "management" | "notebook_sqlite" };
        readonly source?: "management" | "notebook_sqlite";
      };
    } catch {
      return {
        status: 400,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({ ok: false, reason: "invalid_json" }),
      };
    }
    if (!parsed.action || typeof parsed.action.kind !== "string") {
      return {
        status: 400,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({ ok: false, reason: "missing_action" }),
      };
    }
    const requestedSource =
      parsed.source ??
      parsed.action.source ??
      (url.searchParams.get("source") as "management" | "notebook_sqlite" | null) ??
      null;

    // Unified read/write target disambiguation for legacy colliding revision IDs:
    // Uses the EXACT same dual-source lookup as `GET /api/inspect`:
    // - Active in BOTH sources without explicit `source` -> HTTP 409 leaving both originals intact;
    // - Active in ONLY ONE source without explicit `source` -> routes directly to that sole visible source!
    let resolvedSource: "management" | "notebook_sqlite" | null = requestedSource;
    if (parsed.action.kind === "revert" || parsed.action.kind === "erase") {
      const targetId =
        parsed.action.kind === "revert"
          ? parsed.action.target
          : (parsed.action.target ?? manager.snapshot().active?.id ?? "");
      if (targetId.length > 0 && !requestedSource) {
        const managedTarget = manager.inspectRevision(targetId);
        const notebookTarget = inspectFromNotebookSqlite(storagePath, targetId);
        if (managedTarget && notebookTarget) {
          return {
            status: 409,
            contentType: "application/json; charset=utf-8",
            body: JSON.stringify({
              ok: false,
              reason: "ambiguous_revision_id_across_sources",
              revisionId: targetId,
              candidates: [{ ...managedTarget, source: "management" }, notebookTarget],
              snapshot: manager.detailedSnapshot(),
              notebookRevisions: listActiveRevisionsFromNotebookSqlite(storagePath),
            }),
          };
        }
        if (!managedTarget && notebookTarget) {
          resolvedSource = "notebook_sqlite";
        } else if (managedTarget && !notebookTarget) {
          resolvedSource = "management";
        }
      }
    }

    if (
      parsed.action.kind === "revert" ||
      (parsed.action.kind === "observe" && parsed.action.newRevision !== undefined)
    ) {
      const requestedId =
        typeof parsed.action.newRevision === "string" ? parsed.action.newRevision.trim() : "";
      const mgmtSnap = manager.detailedSnapshot();
      // Reserve BOTH active and historically retired/erased IDs across BOTH management.json and
      // notebook.sqlite so erasing one source never allows the other source to silently reallocate
      // the retired bookmark identity!
      const existsInManagement = requestedId.length > 0 && manager.hasRevisionId(requestedId);
      const existsInNotebookSqlite =
        requestedId.length > 0 && notebookSqliteHasRevisionId(storagePath, requestedId);
      if (existsInManagement || existsInNotebookSqlite) {
        return {
          status: 409,
          contentType: "application/json; charset=utf-8",
          body: JSON.stringify({
            ok: false,
            reason: "revision_id_already_exists_across_sources",
            snapshot: mgmtSnap,
            notebookRevisions: listActiveRevisionsFromNotebookSqlite(storagePath),
          }),
        };
      }
    }

    if (resolvedSource === "notebook_sqlite") {
      const nbRes = applyNotebookSqliteAction(storagePath, parsed.action);
      return {
        status: nbRes.handled && nbRes.ok ? 200 : 409,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          ok: nbRes.handled && nbRes.ok,
          revisionId: nbRes.revisionId,
          reason: nbRes.reason ?? (nbRes.handled ? undefined : "target_revision_unavailable_or_erased"),
          snapshot: manager.detailedSnapshot(),
          notebookRevisions: listActiveRevisionsFromNotebookSqlite(storagePath),
        }),
      };
    }

    if (resolvedSource === "management") {
      const mgmtRes = manager.apply(parsed.action);
      return {
        status: mgmtRes.ok ? 200 : 409,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          ...mgmtRes,
          snapshot: manager.detailedSnapshot(),
          notebookRevisions: listActiveRevisionsFromNotebookSqlite(storagePath),
        }),
      };
    }

    const prefersNotebookSqlite =
      (parsed.action.kind === "pin" || parsed.action.kind === "unpin") &&
      manager.snapshot().active === null;
    if (prefersNotebookSqlite) {
      const nbRes = applyNotebookSqliteAction(storagePath, parsed.action);
      if (nbRes.handled) {
        return {
          status: nbRes.ok ? 200 : 409,
          contentType: "application/json; charset=utf-8",
          body: JSON.stringify({
            ok: nbRes.ok,
            reason: nbRes.reason,
            snapshot: manager.detailedSnapshot(),
            notebookRevisions: listActiveRevisionsFromNotebookSqlite(storagePath),
          }),
        };
      }
    }
    const result = manager.apply(parsed.action);
    if (!result.ok) {
      const nbRes = applyNotebookSqliteAction(storagePath, parsed.action);
      if (nbRes.handled) {
        return {
          status: nbRes.ok ? 200 : 409,
          contentType: "application/json; charset=utf-8",
          body: JSON.stringify({
            ok: nbRes.ok,
            reason: nbRes.reason,
            snapshot: manager.detailedSnapshot(),
            notebookRevisions: listActiveRevisionsFromNotebookSqlite(storagePath),
          }),
        };
      }
    }
    return {
      status: result.ok ? 200 : 409,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        ...result,
        snapshot: manager.detailedSnapshot(),
        notebookRevisions: listActiveRevisionsFromNotebookSqlite(storagePath),
      }),
    };
  }

  return {
    status: 404,
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify({ ok: false, reason: "not_found" }),
  };
}

/**
 * On-demand local HTTP management server (loopback 127.0.0.1 ONLY; NEVER started automatically
 * during ordinary headless CLI or kernel operations!).
 */
export class OnDemandManagementWebServer {
  private server: Server | null = null;
  private running = false;
  private boundPort: number | null = null;
  readonly storagePath: string;

  constructor(storagePath: string) {
    this.storagePath = storagePath;
  }

  isRunning(): boolean {
    return this.running;
  }

  getUrl(): string | null {
    return this.running && this.boundPort !== null ? `http://127.0.0.1:${this.boundPort}` : null;
  }

  handleLocalRequest(req: ManagementWebRequest): ManagementWebResponse {
    return dispatchManagementWebRequest(this.storagePath, req);
  }

  async start(port = 0): Promise<{ readonly url: string; readonly port: number }> {
    if (this.running && this.boundPort !== null) {
      return { url: `http://127.0.0.1:${this.boundPort}`, port: this.boundPort };
    }
    return await new Promise((resolvePromise, rejectPromise) => {
      const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const response = dispatchManagementWebRequest(this.storagePath, {
            method: req.method ?? "GET",
            path: req.url ?? "/",
            body: Buffer.concat(chunks).toString("utf8"),
          });
          res.writeHead(response.status, { "content-type": response.contentType });
          res.end(response.body);
        });
      });
      srv.on("error", rejectPromise);
      srv.listen(port, "127.0.0.1", () => {
        const addr = srv.address();
        const actualPort = typeof addr === "object" && addr ? addr.port : port;
        this.server = srv;
        this.boundPort = actualPort;
        this.running = true;
        resolvePromise({ url: `http://127.0.0.1:${actualPort}`, port: actualPort });
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) {
      this.running = false;
      this.boundPort = null;
      return;
    }
    const srv = this.server;
    this.server = null;
    this.running = false;
    this.boundPort = null;
    await new Promise<void>((resolvePromise) => {
      srv.close(() => resolvePromise());
    });
  }
}

export function getManagementStoragePath(workspaceDir: string): string {
  return managementPath(workspaceDir);
}

// On-demand CLI entry point:
//   bun src/learning-scientist/management/web-server.ts --workspace <dir> [--port 4318]
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const wsIdx = args.indexOf("--workspace");
  const portIdx = args.indexOf("--port");
  const workspace = wsIdx >= 0 && args[wsIdx + 1] ? args[wsIdx + 1]! : process.cwd();
  const port = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : 4318;
  const server = new OnDemandManagementWebServer(getManagementStoragePath(workspace));
  const started = await server.start(Number.isFinite(port) ? port : 4318);
  console.log(JSON.stringify({ status: "listening", url: started.url, storagePath: server.storagePath }));
}
