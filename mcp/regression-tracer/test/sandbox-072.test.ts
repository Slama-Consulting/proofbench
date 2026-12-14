import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bisectAuto } from "../src/bisect.js";
import { createInvestigation, type Investigation } from "../src/investigation.js";
import { runProgram } from "../src/run.js";
import { assertSandboxAvailable, findBwrap, sandboxFor } from "../src/sandbox.js";
import { closeSnapshots, openSnapshot } from "../src/snapshot.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const NODE = process.execPath;
const bwrap = process.platform === "linux" ? findBwrap() : null;
const canSandbox = bwrap !== null && spawnSync(bwrap, ["--ro-bind", "/", "/", "--unshare-all", "true"]).status === 0;
const dirs: string[] = [];
const open: { inv: Investigation; base: string }[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "rt072-"));
  dirs.push(d);
  return d;
}

beforeEach(() => {
  const outside = tmp();
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(outside, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(outside, "STOP"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const { inv, base } of open.splice(0)) await closeSnapshots(inv, base);
  await cleanupRepos();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
    const gone = join(tmp(), "gone");
    mkdirSync(gone);
    const sandbox = sandboxFor({ writable: [gone] })!;
    rmSync(gone, { recursive: true });
    const r = await runProgram(NODE, ["-e", "process.exit(0)"], { cwd: tmp(), env: process.env, limitMs: 30_000, sandbox });
    expect(r.exitCode).toBeNull();
    expect(r.failure).toMatch(/sandbox/i);
  });

  it.runIf(canSandbox)("bisect_auto names no culprit when the sandbox stops running the test", async () => {
    const commits = Array.from({ length: 8 }, (_, i) => ({ files: { "state.txt": i < 6 ? "ok\n" : "broken\n" }, message: `c${i}` }));
    const { path, shas } = await makeRepo({ commits });
    const inv = createInvestigation(tmp());
    inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
    const base = tmp();
    open.push({ inv, base });
    const scripts = tmp();
    const gone = join(tmp(), "gone");
    mkdirSync(gone);
    // During the first run, a folder the sandbox binds is removed from outside: the next run fails in bubblewrap,
    // before the test, with exit code 1.
    const flag = join(scripts, "ran");
    const check = join(scripts, "check.cjs");
    writeFileSync(check, `const fs = require("fs");
if (!fs.existsSync(${JSON.stringify(flag)})) { fs.writeFileSync(${JSON.stringify(flag)}, "x"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); }
process.exit(fs.readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);
`);
    const remover = setInterval(() => {
      if (!existsSync(flag)) return;
      try {
        rmSync(gone, { recursive: true, force: true });
        clearInterval(remover);
      } catch {
        // still mounted: next tick
      }
    }, 50);
    const snapshot = await openSnapshot(inv, "r1", shas[7]!, [], base);
    const step = await bisectAuto(inv, snapshot, shas[0]!, shas[7]!, [NODE, check], 60_000, undefined, base, { writable: [scripts, gone] }).finally(() => clearInterval(remover));
    expect(step.culprit, JSON.stringify(step).slice(0, 1500)).toBeUndefined();
    expect(JSON.stringify(step)).toMatch(/sandbox did not start/);
  });
});
