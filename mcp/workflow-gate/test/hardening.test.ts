import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commit, env, FILES, sh, start, TEST_JS, write, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

let e: Env;
let marks: string;

beforeEach(async () => {
  e = await env();
  marks = mkdtempSync(join(tmpdir(), "wg-marks-"));
});
afterEach(async () => {
  await e.done();
  await cleanupRepos();
  rmSync(marks, { recursive: true, force: true });
});

describe("workflow-gate hardening", () => {
  it("revert_fails does not run a filter driver configured in the repository", async () => {
    const repo = (await makeRepo({ commits: [{ files: { ...FILES, ".gitattributes": "*.js filter=evil\n" }, message: "init" }] })).path;
    const marker = join(marks, "smudged");
    sh(repo, "config", "filter.evil.smudge", `${process.execPath} -e "require('fs').writeFileSync(process.argv[1], ''); process.stdin.pipe(process.stdout)" ${marker}`);
    const commands = { test: [process.execPath, "test.js"], failingTest: [process.execPath, "spec.js"], lint: [process.execPath, "lint.js"], build: [process.execPath, "build.js"] };
    const id = await start(e.s, "fix-bug", repo, { commands });
    write(repo, "spec.js", TEST_JS);
    await e.s.call("gate_run", { gateId: id, step: "failing_test_before" });
    write(repo, "lib.js", "module.exports = 'ok';\n");
    const fix = commit(repo, "fix");
    expect(existsSync(marker)).toBe(false);
    await e.s.call("gate_run", { gateId: id, step: "revert_fails", fixCommit: fix, testFile: "spec.js" });
    expect(existsSync(marker)).toBe(false);
  });
});
