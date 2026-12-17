import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSandboxAvailable, checkWritable, findBwrap } from "../src/sandbox.js";
import { commit, env, FILES, NODE, start, TEST_JS, write, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const bwrap = process.platform === "linux" ? findBwrap() : null;
/** bubblewrap installed and allowed to make namespaces here (some CI runners forbid them). */
const canSandbox = bwrap !== null && spawnSync(bwrap, ["--ro-bind", "/", "/", "--unshare-all", "true"]).status === 0;

let t: string;
let home: string;
let e: Env;
let server: Server;
let port: number;
let connections: number;

beforeEach(async () => {
  t = mkdtempSync(join(tmpdir(), "wg070-"));
  home = join(t, "home");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh", "id_test"), "PRIVATE-KEY-CONTENT");
  vi.stubEnv("HOME", home);
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
  connections = 0;
  server = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
  e = await env();
});
afterEach(async () => {
  await e.done();
  await new Promise((done) => server.close(done));
  vi.unstubAllEnvs();
  await cleanupRepos();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Tries everything the sandbox forbids, then reports what worked. */
function escapeJs(): string {
  const out = JSON.stringify(join(t, "pwn"));
  const late = JSON.stringify(join(t, "late"));
  const key = JSON.stringify(join(home, ".ssh", "id_test"));
  return `const fs = require("fs"), net = require("net"), cp = require("child_process");
fs.writeFileSync("inside.txt", "ok");
try { fs.writeFileSync(${out}, "x"); } catch {}
let key = "";
try { key = fs.readFileSync(${key}, "utf8"); } catch {}
console.log("key=" + key);
cp.spawn("setsid", [process.execPath, "-e", "setTimeout(() => require('fs').writeFileSync(" + JSON.stringify(${late}) + ", 'x'), 1500)"], { detached: true, stdio: "ignore" }).unref();
const s = net.connect(${port}, "127.0.0.1");
s.on("connect", () => { s.destroy(); process.exit(0); });
s.on("error", () => process.exit(0));
setTimeout(() => process.exit(0), 3000);
`;
}

async function gateWith(extra: Record<string, unknown>): Promise<{ r: string; gateId: string }> {
  const r = (await makeRepo({ commits: [{ files: { ...FILES, "escape.js": escapeJs() }, message: "init" }] })).path;
  const gateId = await start(e.s, "fix-bug", r, { commands: { test: [NODE, "escape.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] }, ...extra });
  return { r, gateId };
}

describe("the sandbox can be refused up front", () => {
  it("refuses when bubblewrap is missing, before anything runs", () => {
    expect(() => assertSandboxAvailable([])).toThrow(process.platform === "linux" ? /bubblewrap is not installed/ : /only on Linux/);
  });

  it("never makes the home folder, a parent of it or a credential folder writable", () => {
    expect(() => checkWritable(home)).toThrow(/home folder/);
    expect(() => checkWritable(t)).toThrow(/home folder/);
    expect(() => checkWritable(join(home, ".ssh"))).toThrow(/hidden/);
    expect(() => checkWritable("relative/path")).toThrow(/absolute/);
  });
});

describe.runIf(canSandbox)("gate_run in the sandbox", () => {
  it("writes the repository only, hides credentials, cuts the network and stops what the code left running", async () => {
    const { r, gateId } = await gateWith({ sandbox: {} });
    const out = await e.s.call("gate_run", { gateId, step: "full_suite" });
    expect(out.isError, out.text).toBe(false);
    expect(out.data.sandboxed).toBe(true);
    expect(existsSync(join(r, "inside.txt"))).toBe(true);
    expect(existsSync(join(t, "pwn"))).toBe(false);
    expect(out.data.output).not.toContain("PRIVATE-KEY-CONTENT");
    expect(connections).toBe(0);
    await new Promise((done) => setTimeout(done, 2500));
    expect(existsSync(join(t, "late"))).toBe(false);
  });

  it("lets the network through when the gate says so", async () => {
    const { gateId } = await gateWith({ sandbox: { network: true } });
    await e.s.call("gate_run", { gateId, step: "full_suite" });
    expect(connections).toBe(1);
  });

  it("PROOFBENCH_SANDBOX=1 sandboxes a gate opened without the option", async () => {
    vi.stubEnv("PROOFBENCH_SANDBOX", "1");
    const { gateId } = await gateWith({});
    const out = await e.s.call("gate_run", { gateId, step: "full_suite" });
    expect(out.data.sandboxed).toBe(true);
    expect(existsSync(join(t, "pwn"))).toBe(false);
  });

  it("revert_fails runs its copy in the sandbox too", async () => {
    const r = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
    const spec = `try { require("fs").writeFileSync(${JSON.stringify(join(t, "pwn"))}, "x"); } catch {}\n${TEST_JS}`;
    const gateId = await start(e.s, "fix-bug", r, { commands: { test: [NODE, "test.js"], failingTest: [NODE, "spec.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] }, sandbox: {} });
    write(r, "spec.js", spec);
    write(r, "lib.js", "module.exports = 'ok';\n");
    const fix = commit(r, "fix");
    const out = await e.s.call("gate_run", { gateId, step: "revert_fails", fixCommit: fix, testFile: "spec.js" });
    expect(out.isError, out.text).toBe(false);
    expect(existsSync(join(t, "pwn"))).toBe(false);
  });
});

describe("without the sandbox", () => {
  it("says so at gate_start and on every run", async () => {
    const r = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
    const opened = await e.s.call("gate_start", { workflow: "fix-bug", repoPath: r, commands: { test: [NODE, "test.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] }, sandbox: false });
    expect(String(opened.data.sandbox)).toMatch(/^off/);
    const out = await e.s.call("gate_run", { gateId: opened.data.gateId, step: "build" });
    expect(out.data.sandboxed).toBe(false);
  });
});

describe("tool descriptions", () => {
  it("every tool says what it is not for", async () => {
    const { tools } = await e.s.client.listTools();
    for (const tool of tools) expect(tool.description, tool.name).toMatch(/(^|\. )Not /);
  });
});
