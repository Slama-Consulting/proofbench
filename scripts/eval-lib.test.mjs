// Tests of the routing evaluation's scoring. None of them starts claude.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { confusionTable, firstSkill, metrics, skillName } from "./eval-lib.mjs";
import { childEnv } from "./eval-skills.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const line = (o) => JSON.stringify(o);
const assistant = (...content) => line({ type: "assistant", message: { content } });
const skill = (name) => ({ type: "tool_use", name: "Skill", input: { skill: name } });
const result = (text, extra = {}) => line({ type: "result", subtype: "success", result: text, ...extra });

test("the first Proofbench skill loaded is the answer, without its prefix", () => {
  const stream = [line({ type: "system", subtype: "init" }), assistant({ type: "text", text: "Loading." }, skill("proofbench:fix-bug")), assistant(skill("proofbench:regression-trace")), result("done")].join("\n");
  assert.deepEqual(firstSkill(stream), { skill: "fix-bug", malformed: 0 });
});

test("the router is skipped when a skill follows it, and counts only alone", () => {
  assert.equal(firstSkill([assistant(skill("proofbench:using-proofbench")), assistant(skill("proofbench:read-ticket")), result("x")].join("\n")).skill, "read-ticket");
  assert.equal(firstSkill([assistant(skill("proofbench:using-proofbench")), result("x")].join("\n")).skill, "using-proofbench");
});

test("no Skill call is `none`; another tool is not a skill", () => {
  const stream = [assistant({ type: "text", text: "Here is a recipe." }, { type: "tool_use", name: "Read", input: { file_path: "/x" } }), result("Here is a recipe.")].join("\n");
  assert.deepEqual(firstSkill(stream), { skill: "none", malformed: 0 });
});

test("a skill of another plugin is `other`", () => {
  assert.equal(firstSkill([assistant(skill("engineering:debug")), result("x")].join("\n")).skill, "other");
  assert.equal(skillName("fix-bug"), "fix-bug");
  assert.equal(skillName(undefined), "other");
});

test("malformed lines are counted and skipped", () => {
  const stream = ["{not json", "", "null", assistant(skill("proofbench:clean-up")), "garbage"].join("\n");
  assert.deepEqual(firstSkill(stream), { skill: "clean-up", malformed: 2 });
});

test("a run that never reached the model is an error, not `none`", () => {
  assert.match(firstSkill([assistant({ type: "text", text: "Login expired · Run /login" }), result("Login expired · Run /login")].join("\n")).error, /no model answer/);
  assert.match(firstSkill(result("boom", { is_error: true, subtype: "error_during_execution" })).error, /run failed/);
  assert.equal(firstSkill("").error, "empty stream");
});

test("metrics on a hand-computed example", () => {
  // a: 3 expected, 2 routed to a, 1 to b. b: 1 expected, routed to b. none: 1 expected, routed to a.
  const m = metrics([
    { expected: "a", got: "a" },
    { expected: "a", got: "a" },
    { expected: "a", got: "b" },
    { expected: "b", got: "b" },
    { expected: "none", got: "a" },
  ]);
  assert.equal(m.accuracy, 3 / 5);
  assert.deepEqual(m.labels, ["a", "b", "none"]);
  assert.deepEqual(m.confusion.a, { a: 2, b: 1, none: 0 });
  assert.deepEqual(m.confusion.none, { a: 1, b: 0, none: 0 });
  // a: precision 2/3 (3 routed), recall 2/3 (3 expected). b: precision 1/2, recall 1. none: never routed.
  assert.equal(m.perLabel.a.precision, 2 / 3);
  assert.equal(m.perLabel.a.recall, 2 / 3);
  assert.equal(m.perLabel.b.precision, 1 / 2);
  assert.equal(m.perLabel.b.recall, 1);
  assert.equal(m.perLabel.b.f1, (2 * 0.5 * 1) / 1.5);
  assert.equal(m.perLabel.none.precision, null);
  assert.equal(m.perLabel.none.recall, 0);
  assert.equal(m.perLabel.none.f1, null);
  assert.match(confusionTable(m), /expected \\ got/);
});

test("metrics of nothing measure nothing", () => {
  assert.equal(metrics([]).accuracy, null);
});

test("the child gets no tracker credential and no parent session, but keeps Claude's sign-in", () => {
  const env = childEnv({
    PATH: "/usr/bin",
    HOME: "/home/u",
    GITLAB_TOKEN: "x",
    JIRA_BASE_URL: "https://jira",
    GITHUB_TOKEN: "x",
    LINEAR_API_KEY: "x",
    GLAB_TOKEN: "x",
    SOME_SECRET: "x",
    DB_PASSWORD: "x",
    ANTHROPIC_API_KEY: "kept",
    CLAUDE_CODE_OAUTH_TOKEN: "kept",
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "sdk",
    CLAUDE_CODE_MESSAGING_TOKEN: "x",
    ANTHROPIC_BASE_URL: "http://host-proxy",
  });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH"]);
});

test("every case of the golden set has an id, a prompt and an expectation the router knows", () => {
  const skills = new Set(["regression-trace", "fix-bug", "build-feature", "clean-up", "security-audit", "analyze-apk", "read-ticket", "none"]);
  const cases = readFileSync(join(root, "evals", "routing.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(cases.length >= 40);
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  for (const c of cases) {
    assert.ok(c.prompt.trim(), c.id);
    assert.ok(skills.has(c.expected), `${c.id}: ${c.expected}`);
  }
  for (const s of skills) assert.ok(cases.some((c) => c.expected === s), `no case for ${s}`);
});
