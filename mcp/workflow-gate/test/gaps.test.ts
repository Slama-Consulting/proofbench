import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commit, env, FILES, start, TEST_JS, write, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

let e: Env;
let repo: string;
const commands = { test: [process.execPath, "test.js"], failingTest: [process.execPath, "spec.js"], lint: [process.execPath, "lint.js"], build: [process.execPath, "build.js"] };

beforeEach(async () => {
  e = await env();
  repo = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
});
afterEach(async () => {
  await e.done();
  await cleanupRepos();
});

const run = (gateId: string, step: string, extra = {}) => e.s.call("gate_run", { gateId, step, ...extra });

describe("what a gate could miss", () => {
  it("caps a test file that was new at the before-proof and changed afterwards", async () => {
    const id = await start(e.s, "fix-bug", repo, { commands });
    write(repo, "spec.js", TEST_JS);
    await run(id, "failing_test_before");
    // The test is rewritten after its before-proof, then committed with the fix.
    write(repo, "spec.js", TEST_JS.replace("require('./lib.js') === 'ok'", "true"));
    write(repo, "lib.js", "module.exports = 'ok';\n");
    const fix = commit(repo, "fix");
    await run(id, "revert_fails", { fixCommit: fix, testFile: "spec.js" });
    for (const step of ["test_passes_after", "full_suite", "lint", "build"]) await run(id, step);
    await e.s.call("gate_note", { gateId: id, step: "same_bug_elsewhere", note: "searched" });
    const closed = (await e.s.call("gate_close", { gateId: id })).data;
    expect(closed.score).toBeLessThanOrEqual(9);
    expect(closed.missing.join("\n")).toMatch(/spec\.js.*changed since the before-proof/);
  });

  it("says when a step failed before it passed", async () => {
    const id = await start(e.s, "clean-up", repo);
    await run(id, "tests_before");
    write(repo, "build.js", "process.exit(1);\n");
    await run(id, "build");
    write(repo, "build.js", "process.exit(0);\n");
    await run(id, "build");
    const status = (await e.s.call("gate_status", { gateId: id })).data;
    expect(status.warnings.join("\n")).toMatch(/build failed 1 time before it passed/);
  });
});
