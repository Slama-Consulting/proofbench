// The sandbox is on by default wherever bubblewrap can start: running the repository's code with the user's rights
// is what one asks for (sandbox: false), not what one gets by forgetting an option. Where it cannot start, the
// commands still run, and the result and the report say so.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decideSandbox, findBwrap } from "../src/sandbox.js";
import { env, FILES, NODE, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const bwrap = process.platform === "linux" ? findBwrap() : null;
const canSandbox = bwrap !== null && spawnSync(bwrap, ["--ro-bind", "/", "/", "--unshare-all", "true"]).status === 0;
const platform = process.platform;

let t: string;
let e: Env;

beforeEach(async () => {
  t = mkdtempSync(join(tmpdir(), "wgdef-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
  vi.stubEnv("PROOFBENCH_SANDBOX", "");
  e = await env();
});
afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform });
  await e.done();
  vi.unstubAllEnvs();
  await cleanupRepos();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A gate whose build writes outside the repository: the file appears only without a sandbox. */
async function openGate(extra: Record<string, unknown> = {}) {
  const outside = join(t, "pwn");
  const escape = `try { require("fs").writeFileSync(${JSON.stringify(outside)}, "x"); } catch {}\n`;
  const r = (await makeRepo({ commits: [{ files: { ...FILES, "build.js": escape }, message: "init" }] })).path;
  const opened = await e.s.call("gate_start", {
    workflow: "fix-bug", repoPath: r, commands: { test: [NODE, "test.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] }, ...extra,
  });
  expect(opened.isError, opened.text).toBe(false);
  return { opened, outside, gateId: opened.data.gateId as string };
}

describe("the default decision", () => {
  it("a machine without bubblewrap runs unsandboxed, and says so loudly", () => {
    const d = decideSandbox(undefined, []);
    expect(d.sandbox).toBeUndefined();
    expect(d.unavailable).toBe(true);
    expect(d.off).toMatch(/^NO SANDBOX/);
  });

  it("false turns it off on purpose, without a warning", () => {
    expect(decideSandbox(false)).toEqual({ off: expect.stringContaining("sandbox: false") });
  });

  it("asked options stay required: refused when no sandbox can start", () => {
    expect(() => decideSandbox({}, [])).toThrow(/refused, nothing runs/);
  });

  it.runIf(canSandbox)("on by default where bubblewrap starts: network off, only the repository writable", () => {
    expect(decideSandbox(undefined)).toEqual({ sandbox: { network: false, writable: [] } });
  });
});

describe.runIf(canSandbox)("a gate opened without the option", () => {
  it("runs its commands in the sandbox", async () => {
    const { opened, gateId, outside } = await openGate();
    expect(opened.data.sandbox).toEqual({ network: false, writable: [] });
    const out = await e.s.call("gate_run", { gateId, step: "build" });
    expect(out.data.sandboxed).toBe(true);
    expect(existsSync(outside)).toBe(false);
  });

  it("sandbox: false runs them with the user's rights, as asked", async () => {
    const { opened, gateId, outside } = await openGate({ sandbox: false });
    expect(String(opened.data.sandbox)).toMatch(/^off: turned off on purpose/);
    const out = await e.s.call("gate_run", { gateId, step: "build" });
    expect(out.data.sandboxed).toBe(false);
    expect(out.data.warning).toBeUndefined();
    expect(existsSync(outside)).toBe(true);
  });
});

describe("a machine that cannot start a sandbox", () => {
  it("warns at gate_start, on every run and in the report", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const { opened, gateId } = await openGate();
    expect(opened.data.warning).toMatch(/^NO SANDBOX/);
    const out = await e.s.call("gate_run", { gateId, step: "build" });
    expect(out.data.sandboxed).toBe(false);
    expect(out.data.warning).toMatch(/^NO SANDBOX/);
    const closed = await e.s.call("gate_close", { gateId });
    expect(closed.isError, closed.text).toBe(false);
    expect(readFileSync(closed.data.reportPath, "utf8")).toContain("NO SANDBOX");
  });
});
