import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bisectAuto } from "../src/bisect.js";
import { createInvestigation, type Investigation } from "../src/investigation.js";
import { findBwrap } from "../src/sandbox.js";
import { closeSnapshots, openSnapshot } from "../src/snapshot.js";
import { connect } from "./helpers/mcp.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const NODE = process.execPath;
const bwrap = process.platform === "linux" ? findBwrap() : null;
const canSandbox = bwrap !== null && spawnSync(bwrap, ["--ro-bind", "/", "/", "--unshare-all", "true"]).status === 0;
const dirs: string[] = [];
const open: { inv: Investigation; base: string }[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "rt070-"));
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

async function setup() {
  const commits = Array.from({ length: 4 }, (_, i) => ({ files: { "state.txt": i < 2 ? "ok\n" : "broken\n" }, message: `c${i}` }));
  const { path, shas } = await makeRepo({ commits });
  const inv = createInvestigation(tmp());
  inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
  const base = tmp();
  open.push({ inv, base });
  return { shas, inv, base };
}

describe.runIf(canSandbox)("bisect_auto in the sandbox", () => {
  it("the command writes only its copy, and the evidence says it ran sandboxed", async () => {
    const { shas, inv, base } = await setup();
    const pwn = join(tmp(), "pwn");
    // The sandbox has its own /tmp: the script's folder is passed as writable, which also makes it visible.
    const scripts = tmp();
    const check = join(scripts, "check.cjs");
    writeFileSync(check, `try { require("fs").writeFileSync(${JSON.stringify(pwn)}, "x"); } catch {}
process.exit(require("fs").readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);
`);
    const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
    const step = await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, [NODE, check], 60_000, undefined, base, { writable: [scripts] });
    expect(step.culprit, JSON.stringify(step).slice(0, 1500)).toBe(shas[2]);
    expect(existsSync(pwn)).toBe(false);
    expect(inv.evidence.some((e) => /sandbox, network off/.test(e.source))).toBe(true);
  });
});

describe("tool descriptions", () => {
  it("every tool says what it is not for, and bisect_auto offers the sandbox", async () => {
    const t = tmp();
    const s = await connect({ root: join(t, "inv"), worktreesDir: join(t, "wt"), configPath: join(t, "config.json") });
    const { tools } = await s.client.listTools();
    for (const tool of tools) expect(tool.description, tool.name).toMatch(/(^|\. )Not /);
    const auto = tools.find((x) => x.name === "bisect_auto")!;
    expect(JSON.stringify(auto.inputSchema)).toContain("sandbox");
    await s.close();
  });
});
