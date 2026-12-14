import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runProgram } from "../src/run.js";
import { assertSandboxAvailable, findBwrap, sandboxFor } from "../src/sandbox.js";
import { env, FILES, NODE, start, write, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const bwrap = process.platform === "linux" ? findBwrap() : null;
const canSandbox = bwrap !== null && spawnSync(bwrap, ["--ro-bind", "/", "/", "--unshare-all", "true"]).status === 0;

let t: string;
beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), "wg072-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupRepos();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("a bubblewrap that cannot start is never read as an exit code", () => {
  // The CI sets it: there the sandbox tests must run, not be skipped.
  it.runIf(process.env.PROOFBENCH_TEST_SANDBOX === "1")("the sandbox works on this machine", () => {
    expect(bwrap).not.toBeNull();
    expect(canSandbox).toBe(true);
  });

  it.runIf(process.platform === "linux")("refuses up front a bubblewrap that installs but cannot start (Ubuntu 24.04 user namespaces)", () => {
    expect(() => assertSandboxAvailable(["/usr/bin/false"])).toThrow(/cannot start/);
  });

  it.runIf(canSandbox)("a sandbox that fails to set up gives no exit code", async () => {
    const gone = join(t, "gone");
    mkdirSync(gone);
    const sandbox = sandboxFor({ writable: [gone] })!;
    rmSync(gone, { recursive: true });
    const r = await runProgram(NODE, ["-e", "process.exit(0)"], { cwd: t, env: process.env, limitMs: 30_000, sandbox });
    expect(r.exitCode).toBeNull();
    expect(r.failure).toMatch(/sandbox/i);
  });

  it.runIf(canSandbox)("a command that started keeps its own exit code and output", async () => {
    const r = await runProgram(NODE, ["-e", "console.log('hello'); process.exit(7)"], { cwd: t, env: process.env, limitMs: 30_000, sandbox: sandboxFor({})! });
    expect(r.exitCode).toBe(7);
    expect(r.stdout).toContain("hello");
    expect(r.failure).toBeUndefined();
  });
});

describe("the gate", () => {
  let e: Env;
  beforeEach(async () => {
    e = await env();
  });
  afterEach(async () => {
    await e.done();
  });

  it.runIf(canSandbox)("failing_test_before is not proven by a sandbox that never ran the test", async () => {
    const r = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
    write(r, "spec.js", "process.exit(0);\n");
    const gone = join(t, "gone");
    mkdirSync(gone);
    const gateId = await start(e.s, "fix-bug", r, {
      commands: { test: [NODE, "test.js"], failingTest: [NODE, "spec.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] },
      sandbox: { writable: [gone] },
    });
    rmSync(gone, { recursive: true });
    const out = await e.s.call("gate_run", { gateId, step: "failing_test_before" });
    expect(out.data.ok, out.text).toBe(false);
    expect(out.data.exitCode).toBeNull();
    expect(String(out.data.failure)).toMatch(/sandbox/i);
  });
});
