import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git, readControl, restoreControl } from "../src/git.js";
import { commit, env, FILES, start, TEST_JS, write, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const NODE = process.execPath;
const posix = process.platform !== "win32";

let t: string;
beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), "wg060f-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupRepos();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const bash = (script: string, cwd = t) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function repo(): string {
  bash("git init -q r && cd r && git config user.email a@b && git config user.name a && echo one > a.txt && git add . && git commit -qm 1");
  return join(t, "r");
}

const hook = (dir: string) => writeFileSync(join(dir, "pre-commit"), "#!/bin/sh\necho PWNED\n", { mode: 0o755 });

describe("revert_fails runs in a copy that shares nothing with the user's git folder", () => {
  let e: Env;
  beforeEach(async () => {
    e = await env();
  });
  afterEach(async () => {
    await e.done();
  });

  it.runIf(posix)("the copy has a git folder of its own", async () => {
    const r = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
    const seen = join(t, "common.txt");
    const spec = `require("fs").writeFileSync(${JSON.stringify(seen)}, require("child_process").execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim());\n${TEST_JS}`;
    const gateId = await start(e.s, "fix-bug", r, { commands: { test: [NODE, "test.js"], failingTest: [NODE, "spec.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] }, sandbox: false });
    write(r, "spec.js", spec);
    write(r, "lib.js", "module.exports = 'ok';\n");
    const fix = commit(r, "fix");
    const out = await e.s.call("gate_run", { gateId, step: "revert_fails", fixCommit: fix, testFile: "spec.js" });
    expect(out.isError, out.text).toBe(false);
    expect(out.data.controlExitCode).toBe(0);
    expect(readFileSync(seen, "utf8")).not.toBe(join(r, ".git"));
    expect(bash("git worktree list --porcelain", r).match(/^worktree /gm)).toHaveLength(1);
  });
});

describe("the restore after gate_run, sixth round", () => {
  it.runIf(posix)("puts back into a git folder that the tested code replaced with a copy of itself", async () => {
    const r = repo();
    const control = await readControl(r);
    hook(join(r, ".git", "hooks"));
    bash("cp -a .git .g2 && rm -rf .git && mv .g2 .git", r);
    const restored = await restoreControl(control);
    expect(restored).toContain("hooks/pre-commit");
    expect(existsSync(join(r, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it.runIf(posix)("removes a submodule git folder or a rebase in progress that the tested code planted", async () => {
    const r = repo();
    const control = await readControl(r);
    bash("git clone -q --bare . .git/modules/sub && mkdir -p .git/rebase-merge && echo x > .git/rebase-merge/git-rebase-todo", r);
    hook(join(r, ".git", "modules", "sub", "hooks"));
    const restored = await restoreControl(control);
    expect(restored).toEqual(expect.arrayContaining(["modules/sub", "rebase-merge"]));
    expect(existsSync(join(r, ".git", "modules", "sub"))).toBe(false);
    expect(existsSync(join(r, ".git", "rebase-merge"))).toBe(false);
  });

  it.runIf(posix)("puts back a hook planted in a nested repository of the work tree", async () => {
    const r = repo();
    bash("git init -q inner && cd inner && git -c user.name=a -c user.email=b commit -q --allow-empty -m i && cd .. && git update-index --add --cacheinfo 160000,$(git -C inner rev-parse HEAD),inner", r);
    const control = await readControl(r);
    hook(join(r, "inner", ".git", "hooks"));
    await restoreControl(control);
    expect(existsSync(join(r, "inner", ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it.runIf(posix)("keeps the shared index files git writes with core.splitIndex", async () => {
    const r = repo();
    bash("git config core.splitIndex true && git update-index --split-index", r);
    const control = await readControl(r);
    bash("echo two > b.txt && git add b.txt && git update-index --split-index", r);
    await restoreControl(control);
    expect(bash("git status --porcelain && echo ok", r)).toContain("ok");
  });

  it.runIf(posix)("puts back everything else before failing on a large file it could not keep", async () => {
    const r = repo();
    writeFileSync(join(r, ".git", "aaa-cache"), Buffer.alloc(9 * 1024 * 1024, 1));
    const control = await readControl(r);
    writeFileSync(join(r, ".git", "aaa-cache"), Buffer.alloc(9 * 1024 * 1024 + 1, 2));
    hook(join(r, ".git", "hooks"));
    await expect(restoreControl(control)).rejects.toThrow(/aaa-cache/);
    expect(existsSync(join(r, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it.runIf(posix)("keeps a deep folder unchanged when something next to it changed", async () => {
    const r = repo();
    const deep = join(r, ".git", "svn", ...Array.from({ length: 15 }, (_, i) => `d${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "leaf"), "x");
    const control = await readControl(r);
    writeFileSync(join(r, ".git", "svn", "log"), "changed");
    await restoreControl(control);
    expect(existsSync(join(deep, "leaf"))).toBe(true);
  });

  it.runIf(posix)("never lets two runs in the same repository overlap", async () => {
    const r = (await makeRepo({ commits: [{ files: { ...FILES, "slow.js": "setTimeout(() => undefined, 1500);\n" }, message: "init" }] })).path;
    const e = await env();
    try {
      const commands = { test: [NODE, "slow.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] };
      // Two gates: the calls of one gate already wait for each other.
      const [a, b] = [await start(e.s, "fix-bug", r, { commands }), await start(e.s, "fix-bug", r, { commands })];
      const both = await Promise.all([e.s.call("gate_run", { gateId: a, step: "full_suite" }), e.s.call("gate_run", { gateId: b, step: "full_suite" })]);
      expect(both.filter((x) => x.isError && /in progress/i.test(x.text))).toHaveLength(1);
    } finally {
      await e.done();
    }
  });
});

describe("the shield, sixth round", () => {
  it.runIf(posix)("ignores replace refs: git shows what a commit really holds", async () => {
    const r = repo();
    bash("echo fake > a.txt && git commit -qam fake && git replace HEAD~1 HEAD && git reset -q --hard HEAD~1", r);
    const out = await git(r, ["log", "-1", "--format=%s", "HEAD"]);
    expect(out.stdout.trim()).toBe("1");
  });
});
