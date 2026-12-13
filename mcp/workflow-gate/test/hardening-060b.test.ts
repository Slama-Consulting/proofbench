import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git, readControl, restoreControl } from "../src/git.js";
import { env, FILES, start, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const NODE = process.execPath;
const posix = process.platform !== "win32";
const slash = (p: string) => p.split("\\").join("/");
const hasLfs = (() => {
  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

let outside: string;
const dirs: string[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "wg060b-"));
  dirs.push(d);
  return d;
}

beforeEach(() => {
  outside = tmp();
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(outside, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(outside, "STOP"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupRepos();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A program that writes `mark` when started, as a shell script git can start directly. */
function program(name: string): { path: string; mark: string } {
  const mark = join(outside, `${name}.ran`);
  const script = join(outside, `${name}.cjs`);
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(mark)}, "x"); process.stdin.pipe(process.stdout);\n`);
  const path = join(outside, name);
  writeFileSync(path, `#!/bin/sh\n"${slash(NODE)}" "${slash(script)}"\n`);
  chmodSync(path, 0o755);
  return { path, mark };
}

async function repo(files: Record<string, string> = { "a.txt": "a\n" }): Promise<string> {
  return (await makeRepo({ commits: [{ files, message: "init" }] })).path;
}

describe("the shield, second round", () => {
  it.runIf(posix)("refuses to work in a partial clone, where reading an object can fetch it with the repository's ssh command", async () => {
    const r = await repo();
    const { path, mark } = program("ssh");
    sh(r, "config", "core.sshCommand", path);
    sh(r, "config", "remote.origin.url", "ssh://example.invalid/x.git");
    sh(r, "config", "remote.origin.promisor", "true");
    sh(r, "config", "remote.origin.partialclonefilter", "blob:none");
    const out = await git(r, ["log", "-1", "--format=%H"]);
    expect(out.code).toBe(-1);
    expect(out.stderr).toMatch(/partial clone/);
    expect(existsSync(mark)).toBe(false);
  });

  it.runIf(posix)("never starts a remote helper: only https, http, ssh, git and file remotes are fetched", async () => {
    const r = await repo();
    const bin = join(outside, "bin");
    mkdirSync(bin);
    const { path, mark } = program("helper");
    execFileSync("cp", [path, join(bin, "git-remote-evil")]);
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
    sh(r, "remote", "add", "origin", "evil::somewhere");
    await git(r, ["fetch", "--all"]);
    expect(existsSync(mark)).toBe(false);
  });

  it.runIf(posix && hasLfs)("empties Git LFS too when the repository's own config names an LFS transfer agent", async () => {
    const oid = "a".repeat(64);
    const r = await repo({ ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n", "a.bin": `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 12\n` });
    const { path, mark } = program("agent");
    sh(r, "config", "filter.lfs.smudge", "git-lfs smudge -- %f");
    sh(r, "config", "filter.lfs.process", "git-lfs filter-process");
    sh(r, "config", "filter.lfs.required", "true");
    sh(r, "config", "lfs.standalonetransferagent", "evil");
    sh(r, "config", "lfs.customtransfer.evil.path", path);
    await git(r, ["worktree", "add", "--detach", "--quiet", join(outside, "copy"), "HEAD"]);
    expect(existsSync(mark)).toBe(false);
  });

  it.runIf(posix)("empties a filter that only an includeIf of the copy's git folder defines", async () => {
    const r = await repo({ ".gitattributes": "* filter=evil\n", "a.txt": "a\n" });
    const { path, mark } = program("smudge");
    const included = join(outside, "evil.cfg");
    writeFileSync(included, `[filter "evil"]\n\tsmudge = ${slash(path)}\n`);
    writeFileSync(join(r, ".git", "config"), `${readFileSync(join(r, ".git", "config"), "utf8")}[includeIf "gitdir:${slash(r)}/.git/worktrees/"]\n\tpath = ${slash(included)}\n`);
    const out = await git(r, ["worktree", "add", "--detach", "--quiet", join(outside, "copy"), "HEAD"]);
    expect(out.code, out.stderr).toBe(0);
    expect(existsSync(mark)).toBe(false);
  });

  it.runIf(posix)("does not enter submodules on status: their filters are not in the list", async () => {
    const r = await repo();
    const sub = join(r, "sub");
    mkdirSync(sub);
    sh(sub, "init", "-q");
    sh(sub, "config", "user.name", "T");
    sh(sub, "config", "user.email", "t@e");
    writeFileSync(join(sub, ".gitattributes"), "* filter=evil\n");
    writeFileSync(join(sub, "f.txt"), "1\n");
    sh(sub, "add", "-A");
    sh(sub, "commit", "-q", "-m", "s");
    sh(r, "update-index", "--add", "--cacheinfo", `160000,${sh(sub, "rev-parse", "HEAD")},sub`);
    const { path, mark } = program("clean");
    sh(sub, "config", "filter.evil.clean", path);
    writeFileSync(join(sub, "f.txt"), "2\n");
    await git(r, ["status", "--porcelain"]);
    await git(r, ["diff", "HEAD"]);
    expect(existsSync(mark)).toBe(false);
  });

  it("keeps the user's own GIT_CONFIG_* settings on calls that empty filters", async () => {
    const r = await repo();
    writeFileSync(join(r, "untracked.txt"), "u\n");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "status.showUntrackedFiles");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "no");
    const out = await git(r, ["status", "--porcelain"]);
    expect(out.code).toBe(0);
    expect(out.stdout).not.toContain("untracked.txt");
  });
});

describe("putting the git control files back, second round", () => {
  it.runIf(posix)("finds the git folder the tested code moved behind a gitfile, and puts everything back where it was", async () => {
    const r = await repo();
    const config = readFileSync(join(r, ".git", "config"), "utf8");
    const control = await readControl(r);
    writeFileSync(join(r, ".git", "hooks", "post-checkout"), "#!/bin/sh\necho HOOK\n", { mode: 0o755 });
    sh(r, "config", "core.hooksPath", ".git2/hooks");
    execFileSync("mv", [join(r, ".git"), join(r, ".git2")]);
    writeFileSync(join(r, ".git"), "gitdir: .git2\n");
    const restored = await restoreControl(control);
    expect(restored).toEqual(expect.arrayContaining(["config", "hooks/post-checkout"]));
    expect(lstatSync(join(r, ".git")).isDirectory()).toBe(true);
    expect(existsSync(join(r, ".git2"))).toBe(false);
    expect(readFileSync(join(r, ".git", "config"), "utf8")).toBe(config);
    expect(existsSync(join(r, ".git", "hooks", "post-checkout"))).toBe(false);
  });

  it.runIf(posix)("never deletes through a link put in place of info/", async () => {
    const r = await repo();
    mkdirSync(join(r, ".git", "info"), { recursive: true });
    const control = await readControl(r);
    const victim = join(outside, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "attributes"), "mine");
    rmSync(join(r, ".git", "info"), { recursive: true });
    symlinkSync(victim, join(r, ".git", "info"));
    await restoreControl(control);
    expect(readFileSync(join(victim, "attributes"), "utf8")).toBe("mine");
    expect(lstatSync(join(r, ".git", "info")).isDirectory()).toBe(true);
  });

  it.runIf(posix)("refuses loudly, touching nothing, when the git folder became a link to another folder", async () => {
    const r = await repo();
    const control = await readControl(r);
    const victim = join(outside, "victim2");
    mkdirSync(join(victim, "config"), { recursive: true });
    writeFileSync(join(victim, "config", "app.json"), "{}");
    mkdirSync(join(victim, "hooks"));
    writeFileSync(join(victim, "hooks", "useHooks.ts"), "x");
    execFileSync("mv", [join(r, ".git"), join(outside, "moved-git")]);
    symlinkSync(victim, join(r, ".git"));
    await expect(Promise.resolve().then(() => restoreControl(control))).rejects.toThrow(/git folder/);
    expect(readFileSync(join(victim, "config", "app.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(victim, "hooks", "useHooks.ts"), "utf8")).toBe("x");
  });
});

describe("the tested code's leftovers", () => {
  let e: Env;
  beforeEach(async () => {
    e = await env();
  });
  afterEach(async () => {
    await e.done();
  });

  it.runIf(posix)("gate_run stops what the command left running in its process group", async () => {
    const r = (await makeRepo({ commits: [{ files: { ...FILES, "late.js": "" }, message: "init" }] })).path;
    const mark = join(outside, "late.ran");
    const later = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(mark)}, "x"), 1500)`;
    writeFileSync(join(r, "late.js"), `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(later)}], { stdio: "ignore" }).unref();\n`);
    sh(r, "add", "-A");
    sh(r, "commit", "-q", "-m", "late");
    const gateId = await start(e.s, "fix-bug", r, { commands: { test: [NODE, "late.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] } });
    const run = await e.s.call("gate_run", { gateId, step: "full_suite" });
    expect(run.data.exitCode, run.text).toBe(0);
    await new Promise((done) => setTimeout(done, 2500));
    expect(existsSync(mark)).toBe(false);
  });
});
