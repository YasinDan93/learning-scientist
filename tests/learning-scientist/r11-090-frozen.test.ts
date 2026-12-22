import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runInstallMcpCommand } from "../../src/learning-scientist/cli/install.ts";
import { LEARNING_SCIENTIST_VERSION, runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { runSelfInstallCommand } from "../../src/learning-scientist/cli/self-update.ts";

const repo = resolve(import.meta.dir, "../..");
const root = existsSync(join(repo, "npm", "build-packages.mjs")) ? repo : join(repo, "docs/learning-scientist/oss/root");
const dirs: string[] = [];
function temp(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
// The compiled binary refuses storage under temp directories, so its fixtures live in the checkout.
function inRepo(prefix: string) {
  const dir = realpathSync(mkdtempSync(join(repo, prefix)));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

let bundle = "";
beforeAll(() => {
  bundle = join(temp("ls090-"), "cli.mjs");
  const built = spawnSync(process.execPath, ["build", "--target=node", join(repo, "src/learning-scientist/cli/node-entry.ts"), "--outfile", bundle], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(built.stderr);
}, 60_000);

function mcpWorld(platform?: string) {
  const base = temp("ls090m-");
  const ws = join(base, "ws");
  const lsHome = join(base, "home", ".learning-scientist");
  mkdirSync(ws);
  mkdirSync(join(lsHome, "bin"), { recursive: true });
  const env = { HOME: join(base, "home"), USERPROFILE: join(base, "home"), PATH: "/usr/bin:/bin", LEARNING_SCIENTIST_HOME: lsHome };
  const plan = (extra: string[]) => {
    const r = runLearningScientistCli({ argv: ["install", "--host", "mcp", "--workspace", ws, "--principal", "owner", ...extra], env, forbiddenRoots: [join(base, "forbidden")], ...(platform ? { platform } : {}) } as never);
    expect(r.exitCode).toBe(0);
    return JSON.parse(r.stdout);
  };
  return { base, lsHome, plan };
}

describe("0.9.0 MCP client settings for a JS entry", () => {
  test("a .mjs --bin is started through node in every client format", () => {
    const w = mcpWorld();
    const mjs = join(w.lsHome, "bin", "cli.mjs");
    const out = w.plan(["--bin", mjs]);
    expect(out.mcpServerCommand.slice(0, 3)).toEqual([process.execPath, mjs, "mcp"]);
    const generic = out.clientConfigs.mcpServers.mcpServers["learning-scientist"];
    expect([generic.command, generic.args[0], generic.args[1]]).toEqual([process.execPath, mjs, "mcp"]);
    const vscode = out.clientConfigs.vscode.servers["learning-scientist"];
    expect([vscode.command, vscode.args[0]]).toEqual([process.execPath, mjs]);
    expect(out.clientConfigs.opencode.mcp["learning-scientist"].command.slice(0, 3)).toEqual([process.execPath, mjs, "mcp"]);
    expect(out.clientConfigs.grok.toml).toContain(`command = ${JSON.stringify(process.execPath)}`);
    expect(out.clientConfigs.grok.toml).toContain(`args = [${JSON.stringify(mjs)}, "mcp"`);
  });

  test("any other --bin keeps today's output", () => {
    const w = mcpWorld();
    const exe = join(w.lsHome, "bin", "learning-scientist.exe");
    const out = w.plan(["--bin", exe]);
    expect(out.mcpServerCommand[0]).toBe(exe);
    expect(out.mcpServerCommand[1]).toBe("mcp");
    const generic = out.clientConfigs.mcpServers.mcpServers["learning-scientist"];
    expect([generic.command, generic.args[0]]).toEqual([exe, "mcp"]);
  });

  test("on Windows the default is cli.mjs when it exists, the .exe otherwise", () => {
    const w = mcpWorld("win32");
    const exe = join(w.lsHome, "bin", "learning-scientist.exe");
    expect(w.plan([]).mcpServerCommand[0]).toBe(exe);
    writeFileSync(join(w.lsHome, "bin", "cli.mjs"), "// x\n");
    const withJs = w.plan([]).mcpServerCommand;
    expect(withJs.slice(0, 2)).toEqual([process.execPath, join(w.lsHome, "bin", "cli.mjs")]);
  });
});

describe("0.9.0 self-install on Windows (JS distribution)", () => {
  function selfInstall(base: string) {
    const home = join(base, "home");
    mkdirSync(home, { recursive: true });
    const lsHome = join(home, ".learning-scientist");
    const env = { HOME: home, USERPROFILE: home, LEARNING_SCIENTIST_HOME: lsHome, PATH: "", LEARNING_SCIENTIST_UPDATE_CONFIRMED: "1" };
    const res = runSelfInstallCommand({ currentVersion: LEARNING_SCIENTIST_VERSION, selfPath: bundle, env, platform: "win32" });
    return { res, lsHome, bin: join(lsHome, "bin") };
  }

  test("writes cli.mjs and a CRLF learning-scientist.cmd that quotes both paths", () => {
    const { res, bin } = selfInstall(temp("ls090w-"));
    expect(res.stderr).toBe("");
    expect(res.exitCode).toBe(0);
    expect(readFileSync(join(bin, "cli.mjs")).equals(readFileSync(bundle))).toBe(true);
    const cmd = readFileSync(join(bin, "learning-scientist.cmd"), "utf8");
    expect(cmd.split("\r\n")).toEqual([
      "@echo off",
      `"${process.execPath}" --disable-warning=ExperimentalWarning "${join(bin, "cli.mjs")}" %*`,
      "",
    ]);
    expect(res.stdout).toContain("Previous version: unknown");
    expect(readdirSync(bin).sort()).toEqual(["cli.mjs", "learning-scientist.cmd"]);
  }, 30_000);

  test("paths that cmd.exe would reinterpret are refused before anything is written", () => {
    const base = join(temp("ls090p-"), "100%done");
    mkdirSync(base);
    const { res, lsHome } = selfInstall(base);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("path_unsupported_for_cmd");
    expect(existsSync(join(lsHome, "bin"))).toBe(false);
  }, 30_000);

  test("an older learning-scientist.exe is left alone and called out", () => {
    const base = temp("ls090e-");
    const bin = join(base, "home", ".learning-scientist", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "learning-scientist.exe"), "old exe");
    const { res } = selfInstall(base);
    expect(res.exitCode).toBe(0);
    expect(readFileSync(join(bin, "learning-scientist.exe"), "utf8")).toBe("old exe");
    expect(res.stdout).toContain("learning-scientist.exe");
    expect(res.stdout).toContain("no longer updated");
    expect(res.stdout).toContain("install --host mcp");
  }, 30_000);
});

describe("0.9.0 one npm package", () => {
  test("the npm entry has no Windows platform branch and the manifest no optional dependency", () => {
    const launcher = readFileSync(join(root, "npm", "learning-scientist", "bin", "learning-scientist.cjs"), "utf8");
    expect(launcher).not.toContain("windows-x64");
    expect(launcher).not.toContain("platform package");
    const pkg = JSON.parse(readFileSync(join(root, "npm", "learning-scientist", "package.json"), "utf8"));
    expect(pkg.optionalDependencies).toBeUndefined();
  });

  test("the builder takes only --js and --out", () => {
    const old = spawnSync("node", [join(root, "npm", "build-packages.mjs"), "--binaries", tmpdir(), "--js", bundle, "--out", join(temp("ls090b-"), "o")], { encoding: "utf8" });
    expect(old.status).toBe(2);
    expect(old.stderr).toContain("--js");
    const out = join(temp("ls090o-"), "o");
    expect(spawnSync("node", [join(root, "npm", "build-packages.mjs"), "--js", bundle, "--out", out], { encoding: "utf8" }).status).toBe(0);
    expect(readdirSync(out)).toEqual(["learning-scientist"]);
  }, 30_000);

  test("the READMEs no longer promise a Windows platform package", () => {
    for (const name of ["README.md", "README.zh-CN.md", "README.zh-TW.md"]) {
      const text = readFileSync(join(root, name), "utf8");
      expect(text).not.toContain("learning-scientist-windows-x64");
      expect(text).not.toContain("optionalDependencies");
    }
  });
});

describe("0.9.0 a standalone binary never treats itself as node", () => {
  let exe = "";
  let nodeDir = "";
  beforeAll(() => {
    exe = join(temp("ls090x-"), "learning-scientist");
    const built = spawnSync(process.execPath, ["build", "--compile", join(repo, "src/learning-scientist/cli/main.ts"), "--outfile", exe], { encoding: "utf8" });
    if (built.status !== 0) throw new Error(built.stderr);
    nodeDir = join(temp("ls090n-"), "bin");
    mkdirSync(nodeDir);
    symlinkSync(realpathSync(Bun.which("node")!), join(nodeDir, "node"));
  }, 120_000);

  function plan(pathValue: string) {
    const base = inRepo(".ls090s-");
    const ws = join(base, "ws");
    const home = join(base, "home");
    mkdirSync(ws);
    mkdirSync(join(home, ".learning-scientist", "bin"), { recursive: true });
    const mjs = join(home, ".learning-scientist", "bin", "cli.mjs");
    copyFileSync(bundle, mjs);
    const r = spawnSync(exe, ["install", "--host", "mcp", "--workspace", ws, "--principal", "owner", "--bin", mjs], { env: { HOME: home, PATH: pathValue }, encoding: "utf8" });
    return { r, mjs, home };
  }

  test.skipIf(process.platform === "win32")("uses node from PATH and the generated command really serves MCP", () => {
    const { r, mjs, home } = plan(`${nodeDir}:/usr/bin:/bin`);
    expect(r.status).toBe(0);
    const cmd: string[] = JSON.parse(r.stdout).mcpServerCommand;
    expect(cmd[0]).toBe(join(nodeDir, "node"));
    expect(cmd[1]).toBe(mjs);
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const run = spawnSync(cmd[0]!, cmd.slice(1), { env: { HOME: home, PATH: "/usr/bin:/bin" }, input: `${line}\n`, encoding: "utf8", timeout: 20_000 });
    expect(run.stdout).toContain('"serverInfo"');
  }, 60_000);

  test.skipIf(process.platform === "win32")("without node it refuses before writing anything", () => {
    const { r, home } = plan("/usr/bin:/bin");
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).toContain("node_not_found");
    expect(existsSync(join(home, ".learning-scientist", "config"))).toBe(false);
  }, 60_000);

  test("on Windows a standalone binary keeps the .exe default even when cli.mjs exists", () => {
    const base = temp("ls090d-");
    const ws = join(base, "ws");
    const lsHome = join(base, "home", ".learning-scientist");
    mkdirSync(ws);
    mkdirSync(join(lsHome, "bin"), { recursive: true });
    writeFileSync(join(lsHome, "bin", "cli.mjs"), "// x\n");
    const input = { workspace: ws, principal: "owner", apply: false, env: { HOME: join(base, "home"), USERPROFILE: join(base, "home"), PATH: "", LEARNING_SCIENTIST_HOME: lsHome }, forbiddenRoots: [join(base, "forbidden")], platform: "win32" };
    const standalone = JSON.parse(runInstallMcpCommand({ ...input, standalone: true } as never).stdout);
    expect(standalone.mcpServerCommand[0]).toBe(join(lsHome, "bin", "learning-scientist.exe"));
    const viaNode = JSON.parse(runInstallMcpCommand({ ...input, standalone: false } as never).stdout);
    expect(viaNode.mcpServerCommand.slice(0, 2)).toEqual([process.execPath, join(lsHome, "bin", "cli.mjs")]);
  });
});
