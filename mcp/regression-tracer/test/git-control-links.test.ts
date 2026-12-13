import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bisectAuto } from "../src/bisect.js";
import { createInvestigation, type Investigation } from "../src/investigation.js";
import { closeSnapshots, openSnapshot } from "../src/snapshot.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const dirs: string[] = [];
const open: { inv: Investigation; base: string }[] = [];
afterEach(async () => {
  for (const { inv, base } of open.splice(0)) await closeSnapshots(inv, base);
  await cleanupRepos();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "rt-links-"));
  dirs.push(d);
  return d;
}

/** A bisect whose tested code runs `body` (Node, with fs, path and the git common dir in `common`). */
async function bisectRunning(body: string) {
  const commits = Array.from({ length: 4 }, (_, i) => ({ files: { "state.txt": i < 2 ? "ok\n" : "broken\n" }, message: `c${i}` }));
  const { path, shas } = await makeRepo({ commits });
  const inv = createInvestigation(await tmp());
  inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
  const base = await tmp();
  open.push({ inv, base });
  const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
  const script = join(await tmp(), "check.cjs");
  await writeFile(script, `const fs = require("fs"); const path = require("path");
const common = require("child_process").execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
${body}
process.exit(fs.readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);
`);
  const step = await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, [process.execPath, script], 60_000, undefined, base);
  const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: path, encoding: "utf8" }).trim();
  return { step, gitDir };
}

describe("putting the git control files back never follows a link", () => {
  it("does not empty a folder that the tested code linked in place of hooks/", async () => {
    const outside = await tmp();
    await writeFile(join(outside, "keep.txt"), "mine");
    const target = outside.split("\\").join("/");
    const { gitDir } = await bisectRunning(
      `if (!fs.lstatSync(path.join(common, "hooks")).isSymbolicLink()) { fs.rmSync(path.join(common, "hooks"), { recursive: true }); fs.symlinkSync(${JSON.stringify(target)}, path.join(common, "hooks")); }`,
    );
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("mine");
    expect(lstatSync(join(gitDir, "hooks")).isSymbolicLink()).toBe(false);
  });

  it("does not write through a link that the tested code put in place of config", async () => {
    const outside = join(await tmp(), "other.txt");
    await writeFile(outside, "untouched");
    const { gitDir } = await bisectRunning(
      `if (!fs.lstatSync(path.join(common, "config")).isSymbolicLink()) { const c = path.join(common, "config"); fs.renameSync(c, c + ".moved"); fs.symlinkSync(${JSON.stringify(outside.split("\\").join("/"))}, c); }`,
    );
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(lstatSync(join(gitDir, "config")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(gitDir, "config"))).toBe(true);
  });
});
