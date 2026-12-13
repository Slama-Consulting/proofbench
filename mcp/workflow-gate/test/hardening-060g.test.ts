import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git, readControl, restoreControl } from "../src/git.js";
import { isolatedCopy, refreshCopyRefs } from "../src/shield.js";
import { commit, env, FILES, start, TEST_JS, write, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const NODE = process.execPath;
const posix = process.platform !== "win32";

let t: string;
beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), "wg060g-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupRepos();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const bash = (script: string, cwd = t) => execFileSync("bash", ["-c", script], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function repo(): { r: string; head: string } {
  bash("git init -q r && cd r && git config user.email a@b && git config user.name a && echo one > a.txt && git add . && git commit -qm 1 && echo two > a.txt && git commit -qam 2");
  const r = join(t, "r");
  return { r, head: bash("git rev-parse HEAD", r).trim() };
}

function victim(): string {
  const v = join(t, "victim");
  mkdirSync(v);
  writeFileSync(join(v, "keep.txt"), "precious");
  return v;
}

describe("git in a copy works on that copy, whatever its config says", () => {
  it.runIf(posix)("a core.worktree written into the copy does not send the servers' clean elsewhere", async () => {
    const { r, head } = repo();
    const copy = join(t, "copy");
    await isolatedCopy(r, copy, head, git);
    const v = victim();
    bash(`git config core.worktree ${v}`, copy);
    await git(copy, ["clean", "-ffdx"]);
    await git(copy, ["reset", "-q", "--hard"]);
    expect(readFileSync(join(v, "keep.txt"), "utf8")).toBe("precious");
  });

  it.runIf(posix)("a copy whose .git became a link, or a file, is refused", async () => {
    const { r, head } = repo();
    const copy = join(t, "copy");
    await isolatedCopy(r, copy, head, git);
    bash(`mv .git real-git && ln -s ${r}/.git .git`, copy);
    expect((await git(copy, ["reset", "-q", "--hard"])).code).toBe(-1);
    rmSync(join(copy, ".git"));
    writeFileSync(join(copy, ".git"), `gitdir: ${r}/.git\n`);
    expect((await git(copy, ["clean", "-ffdx"])).code).toBe(-1);
  });

  it.runIf(posix)("refuses to refresh a copy's names when its config rewrites URLs", async () => {
    const { r, head } = repo();
    const copy = join(t, "copy");
    await isolatedCopy(r, copy, head, git);
    bash(`git config url.${join(t, "other")}.insteadOf ${r}`, copy);
    await expect(refreshCopyRefs(r, copy, git)).rejects.toThrow(/insteadof/i);
  });
});

describe("revert_fails cleans only its copy", () => {
  let e: Env;
  beforeEach(async () => {
    e = await env();
  });
  afterEach(async () => {
    await e.done();
  });

  it.runIf(posix)("a core.worktree the tested code writes into the copy leaves other folders alone", async () => {
    const r = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
    const v = victim();
    const spec = `require("child_process").execFileSync("git", ["config", "core.worktree", ${JSON.stringify(v)}]);\n${TEST_JS}`;
    const gateId = await start(e.s, "fix-bug", r, { commands: { test: [NODE, "test.js"], failingTest: [NODE, "spec.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] } });
    write(r, "spec.js", spec);
    write(r, "lib.js", "module.exports = 'ok';\n");
    const fix = commit(r, "fix");
    await e.s.call("gate_run", { gateId, step: "revert_fails", fixCommit: fix, testFile: "spec.js" });
    expect(readFileSync(join(v, "keep.txt"), "utf8")).toBe("precious");
  });

  it.runIf(posix)("one gate_run at a time per repository, even if the tested code deletes the lock file", async () => {
    const r = (await makeRepo({ commits: [{ files: { ...FILES, "slow.js": "require('fs').rmSync('.git/proofbench-run', { force: true }); require('fs').rmSync('.git/proofbench-run.lock', { force: true }); setTimeout(() => undefined, 1500);\n" }, message: "init" }] })).path;
    const commands = { test: [NODE, "slow.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] };
    const [a, b] = [await start(e.s, "fix-bug", r, { commands }), await start(e.s, "fix-bug", r, { commands })];
    const first = e.s.call("gate_run", { gateId: a, step: "full_suite" });
    await new Promise((done) => setTimeout(done, 700));
    const second = await e.s.call("gate_run", { gateId: b, step: "full_suite" });
    await first;
    expect(second.isError).toBe(true);
    expect(second.text).toMatch(/in progress/i);
  });
});

describe("the restore after gate_run, seventh round", () => {
  it.runIf(posix)("puts back the todo of a rebase the user had in progress", async () => {
    const { r } = repo();
    bash("echo three > a.txt && git commit -qam 3 && GIT_SEQUENCE_EDITOR='sed -i 1s/^pick/edit/' git rebase -q -i HEAD~1", r);
    const todo = join(r, ".git", "rebase-merge", "git-rebase-todo");
    const before = readFileSync(todo, "utf8");
    const control = await readControl(r);
    writeFileSync(todo, `${before}exec touch ${t}/PWNED\n`);
    const restored = await restoreControl(control);
    expect(restored).toContain("rebase-merge/git-rebase-todo");
    expect(readFileSync(todo, "utf8")).toBe(before);
  });

  it.runIf(posix)("puts back the .git file of another linked worktree", async () => {
    const { r } = repo();
    bash(`git worktree add -q --detach ${t}/wt`, r);
    const gitfile = readFileSync(join(t, "wt", ".git"), "utf8");
    const control = await readControl(r);
    writeFileSync(join(t, "wt", ".git"), `gitdir: ${t}/elsewhere\n`);
    await restoreControl(control);
    expect(readFileSync(join(t, "wt", ".git"), "utf8")).toBe(gitfile);
  });

  it.runIf(posix)("removes an objects/info/alternates the tested code added", async () => {
    const { r } = repo();
    const control = await readControl(r);
    mkdirSync(join(r, ".git", "objects", "info"), { recursive: true });
    writeFileSync(join(r, ".git", "objects", "info", "alternates"), `${t}/evil-objects\n`);
    const restored = await restoreControl(control);
    expect(restored.join("\n")).toContain("alternates");
    expect(existsSync(join(r, ".git", "objects", "info", "alternates"))).toBe(false);
  });
});

