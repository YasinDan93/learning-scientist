// Cross-platform SQLite handle-release test (r11 O1.14 R-4).
// Offline, zero external model calls, uses temporary directories only.
// Runs on Linux (/proc/self/fd), macOS (lsof), and Windows (directory rename).

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteDatabase } from "../../src/learning-scientist/store/sqlite-compat.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A leaked handle must fail the test assertion, not teardown.
    }
  }
});

/** Lists files under `dir` still held open by this process; on Windows returns `[dir]` if rename fails. */
function openHandlesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  if (process.platform === "linux") {
    const open: string[] = [];
    for (const fd of readdirSync("/proc/self/fd")) {
      try {
        const target = readlinkSync(`/proc/self/fd/${fd}`);
        if (target.startsWith(dir)) open.push(target);
      } catch {
        // Descriptor closed while scanning.
      }
    }
    return open;
  }
  if (process.platform === "darwin") {
    const res = spawnSync("lsof", ["-p", String(process.pid), "-Fn"], { encoding: "utf8" });
    expect([res.status, res.stdout.length > 0]).toEqual([0, true]);
    return res.stdout
      .split("\n")
      .filter((line) => line.startsWith("n"))
      .map((line) => line.slice(1))
      .filter((path) => path.startsWith(dir));
  }
  try {
    renameSync(dir, `${dir}.moved`);
    renameSync(`${dir}.moved`, dir);
    return [];
  } catch {
    return [dir];
  }
}

describe("r11 SQLite handle release", () => {
  test("openSqliteDatabase releases all database files immediately upon close() after many distinct statements", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ls-handle-rel-")));
    tempDirs.push(dir);
    const dbPath = join(dir, "notebook.sqlite");

    const db = openSqliteDatabase(dbPath, { create: true, readwrite: true });
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);");
    const insert = db.query("INSERT INTO items (id, label) VALUES (?, ?)");
    for (let i = 0; i < 250; i += 1) {
      insert.run(i, `item-${i}`);
      const row = db.query(`SELECT id, label FROM items WHERE id = ${i}`).get() as {
        id: number;
        label: string;
      } | null;
      expect(row).toEqual({ id: i, label: `item-${i}` });
    }
    const count = db.query("SELECT COUNT(*) AS n FROM items").get() as { n: number };
    expect(count.n).toBe(250);

    db.close();
    expect(openHandlesUnder(dir)).toEqual([]);
    db.close();

    // Verify read-only idle snapshot opens also leave zero open files after close().
    const ro = openSqliteDatabase(dbPath, { readonly: true, create: false, snapshotWhenIdle: true });
    for (let i = 0; i < 40; i += 1) {
      const row = ro.query(`SELECT label FROM items WHERE id = ${i}`).get() as { label: string } | null;
      expect(row).toEqual({ label: `item-${i}` });
    }
    ro.close();
    expect(openHandlesUnder(dir)).toEqual([]);
    ro.close();
  });
});
