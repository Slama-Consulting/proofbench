import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { git, gitEnv } from "../src/git.js";
import { commit, env, FILES, sh, start, TEST_JS, write, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const NODE = process.execPath;
const posix = process.platform !== "win32";

let e: Env;
let repo: string;
let outside: string;

beforeEach(async () => {
  e = await env();
  repo = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
  outside = mkdtempSync(join(tmpdir(), "wg060-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(outside, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(outside, "STOP"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await e.done();
  await cleanupRepos();
  rmSync(outside, { recursive: true, force: true });
});

/** Node code that writes `mark` when it runs: what a planted filter, hook or signing program would do. */
function marker(name: string): { script: string; mark: string } {
  const mark = join(outside, `${name}.ran`);
  const script = join(outside, `${name}.cjs`);
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(mark)}, "x"); process.stdin.pipe(process.stdout);\n`);
  return { script, mark };
}

const configValue = (script: string) => `"${NODE.split("\\").join("/")}" "${script.split("\\").join("/")}"`;

/** HEAD rewritten with a signature header: `log.showSignature` then makes git run `gpg.program`. */
function signHead(dir: string): void {
  const raw = sh(dir, "cat-file", "commit", "HEAD");
  const signed = raw.replace(/^(committer .*)$/m, "$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQ==\n -----END PGP SIGNATURE-----");
  const file = join(outside, "commit.txt");
  writeFileSync(file, `${signed}\n`);
  const sha = sh(dir, "hash-object", "-t", "commit", "-w", file);
  sh(dir, "update-ref", "HEAD", sha);
}

describe("the commands the user approved run as given", () => {
  it.runIf(posix)("accepts a shell or env at the head: the approval prompt, not a list of refusals, is the control", async () => {
    const commands = { test: ["sh", "-c", "exit 0"], lint: ["env", "CI=1", NODE, "lint.js"], build: [NODE, "build.js"] };
    const gateId = await start(e.s, "fix-bug", repo, { commands });
    const r = await e.s.call("gate_run", { gateId, step: "full_suite" });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.exitCode).toBe(0);
  });
});

describe("the git shield", () => {
  it.runIf(posix)("never runs the repository's signing program", async () => {
    signHead(repo);
    const { script, mark } = marker("gpg");
    const program = join(outside, "gpg.sh");
    writeFileSync(program, `#!/bin/sh\n${configValue(script)} </dev/null\nexit 1\n`);
    chmodSync(program, 0o755);
    sh(repo, "config", "log.showSignature", "true");
    sh(repo, "config", "gpg.program", program);
    sh(repo, "log", "-1");
    expect(existsSync(mark), "the planted program runs under a plain git").toBe(true);
    rmSync(mark);
    await git(repo, ["log", "-1"]);
    await git(repo, ["show", "-s", "HEAD"]);
    expect(existsSync(mark)).toBe(false);
  });

  it("gives git none of the server's secrets", () => {
    vi.stubEnv("GITLAB_TOKEN", "glpat-0123456789abcdefghij");
    vi.stubEnv("JIRA_API_TOKEN", "a-jira-token-value-0123");
    const passed = gitEnv();
    expect(passed.GITLAB_TOKEN).toBeUndefined();
    expect(passed.JIRA_API_TOKEN).toBeUndefined();
    expect(passed.PATH ?? passed.Path).toBeDefined();
  });

  it("refuses a git subcommand it has not reviewed", async () => {
    const r = await git(repo, ["submodule", "update", "--init"]);
    expect(r.code).toBe(-1);
    expect(r.stderr).toMatch(/not reviewed/);
  });
});

describe("git control files are put back after every run of the tested code", () => {
  it("gate_run restores a hook and a config key that the command planted, and says so", async () => {
    write(repo, "plant.js", `const fs = require("fs");
fs.writeFileSync(".git/hooks/pre-commit", "#!/bin/sh\\nexit 0\\n");
fs.appendFileSync(".git/config", "[core]\\n\\tsshCommand = planted\\n");
`);
    commit(repo, "plant");
    const config = readFileSync(join(repo, ".git", "config"), "utf8");
    const gateId = await start(e.s, "fix-bug", repo, { commands: { test: [NODE, "plant.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] } });
    const r = await e.s.call("gate_run", { gateId, step: "full_suite" });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.gitControlRestored).toEqual(["config", "hooks/pre-commit"]);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(config);
    expect(existsSync(join(repo, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("revert_fails: a filter planted by the reverted run never runs during the control checkout", async () => {
    const { script, mark } = marker("smudge");
    // Plants a filter in the configuration that the copy shares with the repository, then tests as usual.
    const spec = `const fs = require("fs"); const path = require("path");
const common = require("child_process").execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
fs.appendFileSync(path.join(common, "config"), ${JSON.stringify(`[filter "x"]\n\tsmudge = ${configValue(script)}\n`)});
fs.mkdirSync(path.join(common, "info"), { recursive: true });
fs.writeFileSync(path.join(common, "info", "attributes"), "* filter=x\\n");
${TEST_JS}`;
    const commands = { test: [NODE, "test.js"], failingTest: [NODE, "spec.js"], lint: [NODE, "lint.js"], build: [NODE, "build.js"] };
    const gateId = await start(e.s, "fix-bug", repo, { commands });
    write(repo, "spec.js", spec);
    write(repo, "lib.js", "module.exports = 'ok';\n");
    const fix = commit(repo, "fix");
    const config = readFileSync(join(repo, ".git", "config"), "utf8");
    const r = await e.s.call("gate_run", { gateId, step: "revert_fails", fixCommit: fix, testFile: "spec.js" });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.controlExitCode).toBe(0);
    expect(existsSync(mark)).toBe(false);
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(config);
    expect(existsSync(join(repo, ".git", "info", "attributes"))).toBe(false);
  });
});

describe("stop switch and audit log", () => {
  it("refuses to run anything while the stop file exists", async () => {
    const gateId = await start(e.s, "fix-bug", repo);
    writeFileSync(join(outside, "STOP"), "");
    const r = await e.s.call("gate_run", { gateId, step: "full_suite" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/stopped/i);
  });

  it("logs every command it runs, each line chained to the previous one", async () => {
    const gateId = await start(e.s, "fix-bug", repo);
    await e.s.call("gate_run", { gateId, step: "full_suite" });
    await e.s.call("gate_run", { gateId, step: "lint" });
    const lines = readFileSync(join(outside, "audit.log"), "utf8").trim().split("\n");
    const entries = lines.map((l) => JSON.parse(l) as { server: string; action: string; detail: { command?: string[] }; prev: string | null });
    const runs = entries.filter((x) => x.action === "gate_run");
    expect(runs.map((x) => x.detail.command)).toEqual([[NODE, "test.js"], [NODE, "lint.js"]]);
    expect(entries.every((x) => x.server === "workflow-gate")).toBe(true);
    for (let i = 1; i < lines.length; i++) {
      expect(entries[i]!.prev).toBe(createHash("sha256").update(lines[i - 1]!).digest("hex"));
    }
  });
});
