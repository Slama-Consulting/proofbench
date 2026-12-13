import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bisectAuto as rawAuto } from "../src/bisect.js";
import { createInvestigation, type Investigation, type Snapshot } from "../src/investigation.js";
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
  const d = await mkdtemp(join(tmpdir(), "rt-harden-"));
  dirs.push(d);
  return d;
}

const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** Four commits, `state.txt` broken from the third one. */
async function setup(extra: Record<string, string> = {}): Promise<{ inv: Investigation; path: string; shas: string[]; snapshot: Snapshot; base: string }> {
  const commits = Array.from({ length: 4 }, (_, i) => ({ files: { "state.txt": i < 2 ? "ok\n" : "broken\n", ...extra }, message: `commit ${i}` }));
  const { path, shas } = await makeRepo({ commits });
  const inv = createInvestigation(await tmp());
  inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
  const base = await tmp();
  open.push({ inv, base });
  const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
  return { inv, path, shas, snapshot, base };
}

async function script(body: string): Promise<string[]> {
  const file = join(await tmp(), "check.cjs");
  await writeFile(file, `const fs = require("fs");\nconst cp = require("child_process");\n${body}\nprocess.exit(fs.readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);\n`);
  return [process.execPath, file];
}

describe("bisect_auto hardening", () => {
  it("refuses a budget above six hours", async () => {
    const s = await setup();
    await expect(rawAuto(s.inv, s.snapshot, s.shas[0]!, s.shas[3]!, await script(""), 6 * 3_600_000 + 1, undefined, s.base)).rejects.toThrow(/budget/i);
  });

  it("refuses a shell at the head of the command, also behind env", async () => {
    const s = await setup();
    for (const command of [["bash", "-c", "exit 0"], ["zsh", "-c", "exit 0"], ["env", "FOO=1", "sh", "-c", "exit 0"], ["/usr/bin/env", "dash", "-c", "exit 0"]]) {
      await expect(rawAuto(s.inv, s.snapshot, s.shas[0]!, s.shas[3]!, command, 60_000, undefined, s.base), command.join(" ")).rejects.toThrow(/shell/i);
    }
  });

  it("restores the repository's git config and hooks that the tested code changed", async () => {
    const s = await setup();
    const marker = join(await tmp(), "hooked").split("\\").join("/");
    const step = await rawAuto(s.inv, s.snapshot, s.shas[0]!, s.shas[3]!, await script(
      `cp.execFileSync("git", ["config", "core.hooksPath", "${marker}"]);\n` +
      `fs.writeFileSync(require("path").join(cp.execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim(), "hooks", "post-checkout"), "#!/bin/sh\\n", { mode: 0o755 });`,
    ), 60_000, undefined, s.base);
    expect(() => gitIn(s.path, "config", "--get", "core.hooksPath")).toThrow();
    expect(existsSync(join(gitIn(s.path, "rev-parse", "--absolute-git-dir"), "hooks", "post-checkout"))).toBe(false);
    expect(step.gitControlRestored?.join("\n")).toMatch(/config/);
    expect(s.inv.coverage.notExamined.join("\n")).toMatch(/git control files.*restored/);
  });

  it("does not run a filter driver configured in the repository when copying commits", async () => {
    const marker = join(await tmp(), "smudged");
    const { path, shas } = await makeRepo({
      commits: [
        { files: { ".gitattributes": "*.txt filter=evil\n", "state.txt": "ok\n" }, message: "a" },
        { files: { "state.txt": "broken\n" }, message: "b" },
      ],
    });
    gitIn(path, "config", "filter.evil.smudge", `${process.execPath} -e "require('fs').writeFileSync(process.argv[1], '')" ${marker}`);
    gitIn(path, "config", "filter.evil.process", `${process.execPath} -e "require('fs').writeFileSync(process.argv[1], '')" ${marker}`);
    const inv = createInvestigation(await tmp());
    inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
    const base = await tmp();
    open.push({ inv, base });
    const snapshot = await openSnapshot(inv, "r1", shas[1]!, [], base);
    await rawAuto(inv, snapshot, shas[0]!, shas[1]!, await script(""), 60_000, undefined, base);
    expect(existsSync(marker)).toBe(false);
  });
});
