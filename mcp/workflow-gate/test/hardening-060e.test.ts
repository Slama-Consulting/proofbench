import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git, gitEnv, readControl, restoreControl } from "../src/git.js";

const posix = process.platform !== "win32";

let t: string;
beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), "wg060e-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const bash = (script: string) => execFileSync("bash", ["-c", script], { cwd: t, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function repo(): string {
  bash("git init -q r && cd r && git config user.email a@b && git config user.name a && echo one > a.txt && git add . && git commit -qm 1");
  return join(t, "r");
}

describe("the git folder is put back from an allowlist: anything outside what git changes in a run", () => {
  it.runIf(posix)("removes a commondir planted in the main git folder, and any other new file there", async () => {
    const r = repo();
    const control = await readControl(r);
    bash(`mkdir -p evil/hooks && cp r/.git/config evil/config && ln -s ${r}/.git/objects evil/objects && ln -s ${r}/.git/refs evil/refs &&
printf '#!/bin/sh\\necho PWNED\\n' > evil/hooks/pre-commit && chmod +x evil/hooks/pre-commit && echo ${t}/evil > r/.git/commondir && echo x > r/.git/whatever`);
    const restored = await restoreControl(control);
    expect(restored).toEqual(expect.arrayContaining(["commondir", "whatever"]));
    expect(existsSync(join(r, ".git", "commondir"))).toBe(false);
    expect(bash("cd r && echo two >> a.txt && git commit -qam 2 2>&1; echo done")).not.toContain("PWNED");
  });

  it.runIf(posix)("puts back a hook written through a hooks folder that is a link", async () => {
    const r = repo();
    bash("cd r && mkdir -p tools/hooks && rm -rf .git/hooks && ln -s ../tools/hooks .git/hooks");
    const control = await readControl(r);
    writeFileSync(join(r, "tools", "hooks", "pre-commit"), "#!/bin/sh\necho PWNED\n", { mode: 0o755 });
    const restored = await restoreControl(control);
    expect(restored.join("\n")).toContain("pre-commit");
    expect(existsSync(join(r, "tools", "hooks", "pre-commit"))).toBe(false);
    expect(lstatSync(join(r, ".git", "hooks")).isSymbolicLink()).toBe(true);
  });

  it.runIf(posix)("leaves a linked .git/info alone when nothing changed", async () => {
    const r = repo();
    bash("mv r/.git/info info-elsewhere && ln -s ../../info-elsewhere r/.git/info");
    const control = await readControl(r);
    expect(await restoreControl(control)).toEqual([]);
    expect(lstatSync(join(r, ".git", "info")).isSymbolicLink()).toBe(true);
  });

  it.runIf(posix)("watches a relative core.hooksPath in the user's work tree when the run is in a copy", async () => {
    const r = repo();
    bash("cd r && git config core.hooksPath .githooks && mkdir .githooks");
    expect((await git(r, ["worktree", "add", "--detach", join(t, "w"), "HEAD"])).code).toBe(0);
    const control = await readControl(join(t, "w"));
    writeFileSync(join(r, ".githooks", "pre-commit"), "#!/bin/sh\necho PWNED\n", { mode: 0o755 });
    await restoreControl(control);
    expect(existsSync(join(r, ".githooks", "pre-commit"))).toBe(false);
  });

  it.runIf(posix)("does not undo tracked hooks that a checkout changed in the copy", async () => {
    const r = repo();
    bash("cd r && git config core.hooksPath .githooks && mkdir .githooks && echo v1 > .githooks/pre-commit && git add . && git commit -qm hooks1 && echo v2 > .githooks/pre-commit && git commit -qam hooks2");
    expect((await git(r, ["worktree", "add", "--detach", join(t, "w"), "HEAD"])).code).toBe(0);
    const w = join(t, "w");
    const control = await readControl(w);
    expect((await git(w, ["checkout", "-q", "--detach", "HEAD~1"])).code).toBe(0);
    const restored = await restoreControl(control);
    expect(restored.join("\n")).not.toContain(".githooks");
    expect(readFileSync(join(w, ".githooks", "pre-commit"), "utf8")).toBe("v1\n");
  });
});

describe("the shield, fifth round", () => {
  it("gives git only absolute PATH entries: a program in the current folder is never found", () => {
    vi.stubEnv("PATH", `.${delimiter}relative/bin${delimiter}${process.env.PATH ?? ""}`);
    const path = gitEnv().PATH ?? "";
    expect(path.split(delimiter)).not.toContain(".");
    expect(path.split(delimiter)).not.toContain("relative/bin");
  });

  it.runIf(posix)("refuses an include it cannot resolve as git would, %(prefix) included", async () => {
    const r = repo();
    bash("printf '[include]\\n\\tpath = %%(prefix)/etc/x.cfg\\n' >> r/.git/config");
    const out = await git(r, ["status", "--porcelain"]);
    expect(out.code).toBe(-1);
    expect(out.stderr).toMatch(/prefix/);
  });
});
