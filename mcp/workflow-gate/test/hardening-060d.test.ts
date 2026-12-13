import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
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
  t = mkdtempSync(join(tmpdir(), "wg060d-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const bash = (script: string) => execFileSync("bash", ["-c", script], { cwd: t, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const pwned = () => existsSync(join(t, "PWNED"));

function repo(): string {
  bash("git init -q r && cd r && git config user.email a@b && git config user.name a && echo one > a.txt && git add . && git commit -qm 1 && echo two > a.txt && git commit -qam 2");
  return join(t, "r");
}

describe("the shield, fourth round", () => {
  it.runIf(posix)("never starts a transport the repository allows itself, ext:: included", async () => {
    const r = repo();
    bash(`cd r && git config protocol.ext.allow always && git remote add evil "ext::sh -c touch% ${t}/PWNED"`);
    await git(r, ["fetch", "--all", "--tags", "--no-prune", "--no-recurse-submodules", "--no-auto-maintenance"]);
    expect(pwned()).toBe(false);
  });

  it.runIf(posix)("refuses to fetch through a proxy, or without TLS checks, that the repository's own config sets", async () => {
    const r = repo();
    bash(`git init -q up && cd r && git remote add origin ${t}/up && git config http.proxy http://127.0.0.1:9 && git config http.sslVerify false`);
    const out = await git(r, ["fetch", "--all"]);
    expect(out.code).toBe(-1);
    expect(out.stderr).toMatch(/http\.proxy/i);
    expect(out.stderr).toMatch(/http\.sslverify/i);
  });

  it.runIf(posix)("does not let the clean filter run in describe --dirty, blame on the work tree, or hash-object on a file", async () => {
    const r = repo();
    bash(`cd r && git config filter.ev.clean "touch ${t}/PWNED; cat" && echo '* filter=ev' > .git/info/attributes && echo three > a.txt`);
    await git(r, ["describe", "--always", "--dirty"]);
    await git(r, ["blame", "--", "a.txt"]);
    await git(r, ["hash-object", "a.txt"]);
    expect(pwned()).toBe(false);
  });

  it.runIf(posix && hasLfs)("does not download LFS objects unless the user asked for it: .lfsconfig picks the host", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(404).end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const port = (server.address() as { port: number }).port;
    try {
      const global = join(t, "global.gitconfig");
      writeFileSync(global, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n[user]\n\tname = a\n\temail = a@b\n');
      vi.stubEnv("GIT_CONFIG_GLOBAL", global);
      bash(`export GIT_CONFIG_GLOBAL=${global}; git init -q r && cd r && echo '*.bin filter=lfs diff=lfs merge=lfs -text' > .gitattributes && printf '[lfs]\\n\\turl = http://127.0.0.1:${port}/x\\n' > .lfsconfig && echo x > a.txt && git add . && git commit -qm 1 &&
printf 'version https://git-lfs.github.com/spec/v1\\noid sha256:%s\\nsize 12\\n' $(printf %064d 7) > p.bin && GIT_LFS_SKIP_SMUDGE=1 git -c filter.lfs.required=false -c filter.lfs.clean= -c filter.lfs.process= add p.bin && git commit -qm 2 && rm p.bin && git -c filter.lfs.required=false -c filter.lfs.process= -c filter.lfs.smudge= checkout -q HEAD~1`);
      await git(join(t, "r"), ["checkout", "--detach", "master"]);
      expect(hits).toEqual([]);
    } finally {
      server.close();
    }
  });

  it.runIf(posix)("finds the repository through a .git link, so a pipe include is still refused at once", async () => {
    repo();
    bash(`mv r/.git real-git && ln -s ${t}/real-git r/.git && mkfifo fifo && printf '[include]\\n\\tpath = ${t}/fifo\\n' >> real-git/config`);
    const started = Date.now();
    const out = await git(join(t, "r"), ["status", "--porcelain"]);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out.code).toBe(-1);
  }, 20_000);
});

describe("putting the git control files back, fourth round", () => {
  it.runIf(posix)("puts back the hooks of a core.hooksPath inside the work tree, as husky sets it", async () => {
    const r = repo();
    bash("cd r && mkdir -p .husky/_ && printf '#!/bin/sh\\nexit 0\\n' > .husky/_/pre-commit && git config core.hooksPath .husky/_");
    const control = await readControl(r);
    writeFileSync(join(r, ".husky", "_", "pre-commit"), "#!/bin/sh\necho planted\n");
    writeFileSync(join(r, ".husky", "_", "post-checkout"), "#!/bin/sh\necho planted\n");
    const restored = await restoreControl(control);
    expect(restored).toEqual(expect.arrayContaining([".husky/_/pre-commit", ".husky/_/post-checkout"]));
    expect(readFileSync(join(r, ".husky", "_", "pre-commit"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
    expect(existsSync(join(r, ".husky", "_", "post-checkout"))).toBe(false);
  });

  it.runIf(posix)("puts back a file planted in a folder inside hooks/", async () => {
    const r = repo();
    mkdirSync(join(r, ".git", "hooks", "sub"), { recursive: true });
    const control = await readControl(r);
    writeFileSync(join(r, ".git", "hooks", "sub", "x"), "planted");
    const restored = await restoreControl(control);
    expect(restored).toContain("hooks/sub/x");
    expect(existsSync(join(r, ".git", "hooks", "sub", "x"))).toBe(false);
  });

  it.runIf(posix)("removes an included config file that appeared in a folder that did not exist", async () => {
    const r = repo();
    const later = join(t, "later", "x.cfg");
    bash(`printf '[include]\\n\\tpath = ${later}\\n' >> r/.git/config`);
    const control = await readControl(r);
    mkdirSync(join(t, "later"));
    writeFileSync(later, "[core]\n\thooksPath = /tmp\n");
    const restored = await restoreControl(control);
    expect(restored.join("\n")).toContain("x.cfg");
    expect(existsSync(later)).toBe(false);
  });
});

