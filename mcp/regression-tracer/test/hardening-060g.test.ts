import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bisectAuto } from "../src/bisect.js";
import { createInvestigation, type Investigation } from "../src/investigation.js";
import { closeSnapshots, openSnapshot } from "../src/snapshot.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const NODE = process.execPath;
const posix = process.platform !== "win32";
const dirs: string[] = [];
const open: { inv: Investigation; base: string }[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "rt060g-"));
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
  return { path, shas, inv, base };
}

describe("copies, seventh round", () => {
  it("refuses copyFiles that would write into the copy's git folder", async () => {
    const { shas, inv, base } = await setup();
    await expect(openSnapshot(inv, "r1", shas[3]!, [".git/config"], base)).rejects.toThrow(/\.git/);
  });

  it.runIf(posix)("bisect_auto: a core.worktree the tested code writes into the copy never sends the cleanup elsewhere", async () => {
    const { shas, inv, base } = await setup();
    const victim = join(tmp(), "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "keep.txt"), "precious");
    const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
    const check = join(tmp(), "check.cjs");
    writeFileSync(check, `require("child_process").execFileSync("git", ["config", "core.worktree", ${JSON.stringify(victim)}]);
process.exit(require("fs").readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);
`);
    await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, [NODE, check], 60_000, undefined, base);
    expect(readFileSync(join(victim, "keep.txt"), "utf8")).toBe("precious");
  });
});
