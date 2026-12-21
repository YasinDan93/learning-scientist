import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveDisplayTranslations } from "../../src/learning-scientist/session/display-translations.ts";
import { externalWorkspaceDir, MIGRATION_MARKER_NAME, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { migrateWorkspaceStorage } from "../../src/learning-scientist/session/storage-migration.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function sandbox() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ls071-r2-")));
  dirs.push(base);
  const ws = join(base, "ws");
  const legacy = join(ws, ".learning-scientist");
  mkdirSync(legacy, { recursive: true });
  mkdirSync(join(base, "tmp"));
  const root = join(base, "home", ".learning-scientist");
  const cfg = { root, forbiddenRoots: [join(base, "tmp")] };
  return { ws, legacy, cfg, file: join(legacy, "display-translations.json"), lock: join(legacy, "display-translations.lock.sqlite") };
}
const entry = { "zh-CN": { summary: "x" } };

describe("0.7.1 review round 2: migration and translation writes", () => {
  test("migration waits for the translation lock and refuses when it cannot get it", () => {
    const s = sandbox();
    expect(saveDisplayTranslations(s.legacy, "rev-a", entry)).toEqual({ ok: true });
    const holder = new Database(s.lock, { create: true });
    holder.exec("BEGIN EXCLUSIVE;");
    const res = withLearningStorage(s.cfg, () => migrateWorkspaceStorage({ workspace: s.ws }));
    holder.exec("COMMIT;");
    holder.close();
    expect([res.status, res.reason]).toEqual(["refused", "workspace_busy"]);
    expect(existsSync(withLearningStorage(s.cfg, () => externalWorkspaceDir(s.cfg.root, s.ws)))).toBe(false);
    expect(existsSync(join(s.legacy, MIGRATION_MARKER_NAME))).toBe(false);
  }, 30_000);

  test("a writer arriving after migration leaves the old file alone and says so", () => {
    const s = sandbox();
    expect(saveDisplayTranslations(s.legacy, "rev-a", entry)).toEqual({ ok: true });
    writeFileSync(join(s.legacy, "display-translations.lock.sqlite-journal"), "");
    const res = withLearningStorage(s.cfg, () => migrateWorkspaceStorage({ workspace: s.ws }));
    expect(res.status).toBe("migrated");
    expect(res.files.map((f) => f.name)).toEqual(["display-translations.json"]);
    const before = readFileSync(s.file);
    expect(saveDisplayTranslations(s.legacy, "rev-b", entry)).toEqual({ ok: false, warning: "display_translations_store_moved" });
    expect(readFileSync(s.file).equals(before)).toBe(true);
  }, 30_000);
});
