// bisect_auto runs the repository's code on every commit: in the sandbox by default wherever bubblewrap starts.
// Where it cannot start, the bisect still runs, and the result and the evidence say so.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bisectAuto } from "../src/bisect.js";
import { createInvestigation, type Investigation } from "../src/investigation.js";
import { findBwrap } from "../src/sandbox.js";
import { closeSnapshots, openSnapshot } from "../src/snapshot.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const NODE = process.execPath;
const bwrap = process.platform === "linux" ? findBwrap() : null;
const canSandbox = bwrap !== null && spawnSync(bwrap, ["--ro-bind", "/", "/", "--unshare-all", "true"]).status === 0;
const platform = process.platform;
const dirs: string[] = [];
const open: { inv: Investigation; base: string }[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "rtdef-"));
  dirs.push(d);
  return d;
}

beforeEach(() => {
  const outside = tmp();
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(outside, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(outside, "STOP"));
  vi.stubEnv("PROOFBENCH_SANDBOX", "");
});
afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.unstubAllEnvs();
  for (const { inv, base } of open.splice(0)) await closeSnapshots(inv, base);
  await cleanupRepos();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Commits 2 and 3 are broken; the check, kept in the repository, also tries to write outside its copy. */
async function setup(pwn: string) {
  const check = `try { require("fs").writeFileSync(${JSON.stringify(pwn)}, "x"); } catch {}
process.exit(require("fs").readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);
`;
  const commits = Array.from({ length: 4 }, (_, i) => ({ files: { "state.txt": i < 2 ? "ok\n" : "broken\n", "check.cjs": check }, message: `c${i}` }));
  const { path, shas } = await makeRepo({ commits });
  const inv = createInvestigation(tmp());
  inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
  const base = tmp();
  open.push({ inv, base });
  const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
  return { shas, inv, base, snapshot };
}

describe.runIf(canSandbox)("bisect_auto without the option", () => {
  it("runs the command in the sandbox", async () => {
    const pwn = join(tmp(), "pwn");
    const { shas, inv, base, snapshot } = await setup(pwn);
    const step = await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, [NODE, "check.cjs"], 60_000, undefined, base);
    expect(step.culprit, JSON.stringify(step).slice(0, 1500)).toBe(shas[2]);
    expect(existsSync(pwn)).toBe(false);
    expect(step.sandboxWarning).toBeUndefined();
    expect(inv.evidence.some((e) => /sandbox, network off/.test(e.source))).toBe(true);
  });

  it("sandbox: false runs it with the user's rights, as asked", async () => {
    const pwn = join(tmp(), "pwn");
    const { shas, inv, base, snapshot } = await setup(pwn);
    const step = await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, [NODE, "check.cjs"], 60_000, undefined, base, false);
    expect(step.culprit).toBe(shas[2]);
    expect(existsSync(pwn)).toBe(true);
    expect(step.sandboxWarning).toBeUndefined();
  });
});

describe("a machine that cannot start a sandbox", () => {
  it("bisects anyway, and the result and the evidence say it ran unsandboxed", async () => {
    const pwn = join(tmp(), "pwn");
    const { shas, inv, base, snapshot } = await setup(pwn);
    Object.defineProperty(process, "platform", { value: "darwin" });
    const step = await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, [NODE, "check.cjs"], 60_000, undefined, base);
    Object.defineProperty(process, "platform", { value: platform });
    expect(step.culprit, JSON.stringify(step).slice(0, 1500)).toBe(shas[2]);
    expect(step.sandboxWarning).toMatch(/^NO SANDBOX/);
    expect(inv.evidence.some((e) => /NO SANDBOX/.test(e.source))).toBe(true);
  });
});
