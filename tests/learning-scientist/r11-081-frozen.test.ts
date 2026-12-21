import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { escapeTerminalControls, formatJsonStdout } from "../../src/learning-scientist/cli/memory.ts";
import { externalWorkspaceDir, MIGRATION_MARKER_NAME, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { migrateWorkspaceStorage } from "../../src/learning-scientist/session/storage-migration.ts";

const repo = resolve(import.meta.dir, "../..");
const posix = process.platform !== "win32";
const dirs: string[] = [];
function temp(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe.if(posix)("0.8.1 launcher keeps exec for every command", () => {
  test("the installed launcher has a single exec line and no hook special case", () => {
    const node = realpathSync(Bun.which("node")!);
    const home = temp("ls081l-");
    const bundle = join(home, "cli.mjs");
    const built = spawnSync(process.execPath, ["build", "--target=node", join(repo, "src/learning-scientist/cli/node-entry.ts"), "--outfile", bundle], { encoding: "utf8" });
    expect(built.status).toBe(0);
    const env = { HOME: home, PATH: `${dirname(node)}:/usr/bin:/bin`, LEARNING_SCIENTIST_UPDATE_CONFIRMED: "1" };
    expect(spawnSync(node, [bundle, "self-install"], { env, encoding: "utf8" }).status).toBe(0);
    const text = readFileSync(join(home, ".learning-scientist", "bin", "learning-scientist"), "utf8");
    expect(text.match(/exec "\$NODE"/g)?.length).toBe(1);
    expect(text).not.toContain("OUT=$(");
  }, 60_000);
});

describe("0.8.1 bidirectional controls", () => {
  const raw = "a\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069b 中文";
  test("are escaped for display and survive a JSON round trip", () => {
    const shown = escapeTerminalControls(raw);
    expect(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(shown)).toBe(false);
    expect(shown).toContain("\\u202e");
    expect(shown).toContain("b 中文");
    expect(JSON.parse(formatJsonStdout({ text: raw })).text).toBe(raw);
  });
});

describe("0.8.1 damaged translation lock", () => {
  test("refuses with a reason that names the lock and changes nothing", () => {
    const base = temp("ls081m-");
    const ws = join(base, "ws");
    const legacy = join(ws, ".learning-scientist");
    mkdirSync(legacy, { recursive: true });
    mkdirSync(join(base, "tmp"));
    const root = join(base, "home", ".learning-scientist");
    const cfg = { root, forbiddenRoots: [join(base, "tmp")] };
    const lock = join(legacy, "display-translations.lock.sqlite");
    writeFileSync(join(legacy, "display-translations.json"), "{}\n");
    writeFileSync(lock, "not sqlite, and long enough to be read as a database header\n".repeat(4));
    const before = readFileSync(lock);
    const res = withLearningStorage(cfg, () => migrateWorkspaceStorage({ workspace: ws }));
    expect([res.status, res.reason]).toEqual(["refused", "translation_lock_unavailable"]);
    expect(readFileSync(lock).equals(before)).toBe(true);
    expect(existsSync(join(legacy, MIGRATION_MARKER_NAME))).toBe(false);
    expect(existsSync(withLearningStorage(cfg, () => externalWorkspaceDir(cfg.root, ws)))).toBe(false);
    expect(dirname(lock)).toBe(legacy);
  }, 30_000);
});
