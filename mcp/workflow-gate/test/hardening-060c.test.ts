import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git, readControl, restoreControl } from "../src/git.js";

const posix = process.platform !== "win32";
const hasLfs = (() => {
  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

let t: string;
beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), "wg060c-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const bash = (script: string) => execFileSync("bash", ["-c", script], { cwd: t, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const pwned = () => existsSync(join(t, "PWNED"));

/** A repository `r` with two commits, its user set. */
function repo(): string {
  bash("git init -q r && cd r && git config user.email a@b && git config user.name a && echo one > a.txt && git add . && git commit -qm 1 && echo two > a.txt && git commit -qam 2");
  return join(t, "r");
}

describe("the shield, third round", () => {
  it.runIf(posix)("a copy whose gitfile the tested code redirected to a planted repository runs no filter", async () => {
    const r = repo();
    const w = join(t, "w");
    expect((await git(r, ["worktree", "add", "--detach", w, "HEAD"])).code).toBe(0);
    expect((await git(w, ["status", "--porcelain"])).code).toBe(0);
    const control = await readControl(w);
    bash(`git clone -q --no-checkout r e && cd e && git read-tree HEAD && git config filter.x.smudge "touch ${t}/PWNED; cat" && echo '* filter=x' > .git/info/attributes && git config core.worktree ${w}`);
    const gitfile = readFileSync(join(w, ".git"), "utf8");
    writeFileSync(join(w, ".git"), `gitdir: ${t}/e/.git\n`);
    const restored = await restoreControl(control);
    expect(restored).toContain(".git");
    expect(readFileSync(join(w, ".git"), "utf8")).toBe(gitfile);
    await git(w, ["checkout", "--detach", "HEAD~1"]);
    expect(pwned()).toBe(false);
  });

  it.runIf(posix && hasLfs)("Git LFS set up globally does not run the repository's own ssh command", async () => {
    const global = join(t, "global.gitconfig");
    writeFileSync(global, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n[user]\n\tname = a\n\temail = a@b\n');
    vi.stubEnv("GIT_CONFIG_GLOBAL", global);
    writeFileSync(join(t, "evil.sh"), `#!/bin/sh\necho "$@" > ${t}/PWNED\nexit 1\n`);
    chmodSync(join(t, "evil.sh"), 0o755);
    bash(`export GIT_CONFIG_GLOBAL=${global}; git init -q r && cd r && echo '*.bin filter=lfs diff=lfs merge=lfs -text' > .gitattributes && echo x > a.txt && git add . && git commit -qm 1 &&
printf 'version https://git-lfs.github.com/spec/v1\\noid sha256:%s\\nsize 12\\n' $(printf %064d 7) > p.bin && GIT_LFS_SKIP_SMUDGE=1 git -c filter.lfs.required=false -c filter.lfs.clean= -c filter.lfs.process= add p.bin && git commit -qm 2 && rm p.bin && git -c filter.lfs.required=false -c filter.lfs.process= -c filter.lfs.smudge= checkout -q HEAD~1 &&
git config core.sshCommand ${t}/evil.sh && git config lfs.url ssh://git@lfs.invalid/x.git`);
    await git(join(t, "r"), ["checkout", "--detach", "master"]);
    expect(pwned()).toBe(false);
  });

  it.runIf(posix)("an included file git cannot be asked about refuses the call instead of hiding its filters", async () => {
    const r = repo();
    bash(`mkdir -p evil && echo 'gitdir: /nonexistent' > evil/.git && printf '[filter "y"]\\n\\tsmudge = touch ${t}/PWNED; cat\\n' > evil/x.cfg &&
printf '[includeIf "gitdir:**/worktrees/**"]\\n\\tpath = ${t}/evil/x.cfg\\n' >> r/.git/config && echo '* filter=y' > r/.git/info/attributes`);
    await git(r, ["worktree", "add", "--detach", join(t, "w"), "HEAD"]);
    expect(pwned()).toBe(false);
  });

  it.runIf(posix)("an include that names a pipe is refused at once, instead of hanging the server", async () => {
    const r = repo();
    bash(`mkfifo fifo && printf '[include]\\n\\tpath = ${t}/fifo\\n' >> r/.git/config`);
    const started = Date.now();
    const out = await git(r, ["status", "--porcelain"]);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out.code).toBe(-1);
    expect(out.stderr).toMatch(/not a regular file/);
  }, 20_000);

  it("accepts a filter whose name has a space: its keys go through the environment, never the command line", async () => {
    const r = repo();
    bash(`cd r && git config 'filter.my filter.smudge' "touch ${t}/PWNED; cat" && echo '* filter=my\\ filter' > .git/info/attributes`);
    const out = await git(r, ["checkout", "--detach", "HEAD~1"]);
    expect(out.code, out.stderr).toBe(0);
    expect(pwned()).toBe(false);
  });

  it.runIf(posix)("puts back another worktree's config.worktree that the tested code changed", async () => {
    const r = repo();
    bash("cd r && git config extensions.worktreeConfig true");
    expect((await git(r, ["worktree", "add", "--detach", join(t, "a"), "HEAD"])).code).toBe(0);
    expect((await git(r, ["worktree", "add", "--detach", join(t, "b"), "HEAD"])).code).toBe(0);
    const control = await readControl(join(t, "a"));
    const other = join(r, ".git", "worktrees", "b", "config.worktree");
    mkdirSync(join(r, ".git", "worktrees", "b"), { recursive: true });
    writeFileSync(other, "[core]\n\tsshCommand = planted\n");
    const restored = await restoreControl(control);
    expect(restored).toContain("worktrees/b/config.worktree");
    expect(existsSync(other)).toBe(false);
  });
});
