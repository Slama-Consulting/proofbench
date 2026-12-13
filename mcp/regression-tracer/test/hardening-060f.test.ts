import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const d = mkdtempSync(join(tmpdir(), "rt060f-"));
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

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** Four commits (ok, ok, broken, broken), the second tagged `v-good`, the last on a local branch `topic`. */
async function setup() {
  const commits = Array.from({ length: 4 }, (_, i) => ({ files: { "state.txt": i < 2 ? "ok\n" : "broken\n" }, message: `c${i}`, ...(i === 1 ? { tag: "v-good" } : {}) }));
  const { path, shas } = await makeRepo({ commits });
  sh(path, "branch", "topic", shas[3]!);
  sh(path, "checkout", "-q", "--detach", shas[0]!);
  const inv = createInvestigation(tmp());
  inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
  const base = tmp();
  open.push({ inv, base });
  return { path, shas, inv, base };
}

describe("the copies the tested code runs in share nothing with the user's git folder", () => {
  it("opens a copy with a git folder of its own, and registers no worktree in the user's repository", async () => {
    const { path, shas, inv, base } = await setup();
    const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
    expect(sh(snapshot.path, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(join(snapshot.path, ".git"));
    expect(sh(path, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it.runIf(posix)("bisect_auto: what the tested code does to the copy's git folder never reaches the user's", async () => {
    const { path, shas, inv, base } = await setup();
    const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
    const check = join(tmp(), "check.cjs");
    // Plants a hook where git keeps hooks for this copy, then swaps that folder for an identical copy.
    writeFileSync(check, `const fs = require("fs"); const path = require("path"); const cp = require("child_process");
const common = cp.execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
fs.writeFileSync(path.join(common, "hooks", "pre-commit"), "#!/bin/sh\\necho PWNED\\n", { mode: 0o755 });
cp.execFileSync("sh", ["-c", 'cp -a "$0" "$0.2" && rm -rf "$0" && mv "$0.2" "$0"', common]);
process.exit(fs.readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);
`);
    const config = readFileSync(join(path, ".git", "config"), "utf8");
    await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, [NODE, check], 60_000, undefined, base);
    expect(existsSync(join(path, ".git", "hooks", "pre-commit"))).toBe(false);
    expect(readFileSync(join(path, ".git", "config"), "utf8")).toBe(config);
  });

  it("bisects between a tag and a local branch of the user's repository, both known in the copy", async () => {
    const { shas, inv, base } = await setup();
    const snapshot = await openSnapshot(inv, "r1", "topic", [], base);
    const check = join(tmp(), "check.cjs");
    writeFileSync(check, `process.exit(require("fs").readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);\n`);
    const step = await bisectAuto(inv, snapshot, "v-good", "topic", [NODE, check], 60_000, undefined, base);
    expect(step.culprit).toBe(shas[2]);
  });

  it("closing the investigation deletes its copies", async () => {
    const { shas, inv, base } = await setup();
    const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
    await closeSnapshots(inv, base);
    expect(existsSync(snapshot.path)).toBe(false);
  });
});
