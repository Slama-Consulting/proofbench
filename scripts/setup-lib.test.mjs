// Run with: node --test scripts/setup-lib.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validators, winCommandLine, findClient } from "./setup-lib.mjs";

test("JIRA_BASE_URL: an https origin, with or without a context path, is accepted", () => {
  assert.equal(validators.JIRA_BASE_URL("https://jira.example.com"), null);
  assert.equal(validators.JIRA_BASE_URL("https://example.com/jira"), null);
});

test("JIRA_BASE_URL: http, credentials, query and fragment are refused", () => {
  assert.notEqual(validators.JIRA_BASE_URL("http://jira.example.com"), null);
  assert.notEqual(validators.JIRA_BASE_URL("https://u:p@jira.example.com"), null);
  assert.notEqual(validators.JIRA_BASE_URL("https://jira.example.com/?a=1&calc"), null);
  assert.notEqual(validators.JIRA_BASE_URL("https://jira.example.com/#x|y"), null);
});

test("JIRA_BASE_URL: characters a Windows shell would interpret are refused", () => {
  for (const c of ["&", "|", "<", ">", "^", "%", '"', "!"]) {
    assert.notEqual(validators.JIRA_BASE_URL(`https://jira.example.com/a${c}b`), null, c);
  }
});

test("APK_INSPECTOR_JADX: `auto` is accepted, as the server accepts it", () => {
  assert.equal(validators.APK_INSPECTOR_JADX("auto"), null);
});

test("APK_INSPECTOR_JADX: a relative path is refused, as the server refuses it", () => {
  const dir = mkdtempSync(join(tmpdir(), "pb-setup-"));
  writeFileSync(join(dir, "jadx"), "");
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.notEqual(validators.APK_INSPECTOR_JADX("jadx"), null);
  } finally {
    process.chdir(cwd);
  }
  assert.equal(validators.APK_INSPECTOR_JADX(join(dir, "jadx")), null);
});

test("APK_INSPECTOR_JADX: a missing file and a path with quote or percent are refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "pb setup %x"));
  writeFileSync(join(dir, "jadx"), "");
  assert.notEqual(validators.APK_INSPECTOR_JADX(join(tmpdir(), "no-such-jadx-here")), null);
  assert.notEqual(validators.APK_INSPECTOR_JADX(join(dir, "jadx")), null);
});

test("GITLAB_HOST: a bare host only", () => {
  assert.equal(validators.GITLAB_HOST("gitlab.example.com"), null);
  assert.notEqual(validators.GITLAB_HOST("https://gitlab.example.com"), null);
  assert.notEqual(validators.GITLAB_HOST("a..b"), null);
});

test("winCommandLine quotes arguments with spaces or shell characters", () => {
  assert.equal(
    winCommandLine("claude", ["mcp", "add", "-e", "APK_INSPECTOR_JADX=C:\\Program Files\\jadx\\bin\\jadx.bat", "--", "node", "C:/x y/b.mjs"]),
    'claude mcp add -e "APK_INSPECTOR_JADX=C:\\Program Files\\jadx\\bin\\jadx.bat" -- node "C:/x y/b.mjs"',
  );
  assert.equal(winCommandLine("claude", ["a&b"]), 'claude "a&b"');
});

test("winCommandLine refuses what quoting cannot protect", () => {
  for (const bad of ['a"b', "a%PATH%b", "a\nb", "a!b"]) assert.throws(() => winCommandLine("claude", [bad]), undefined, bad);
});

test("findClient skips option values", () => {
  assert.equal(findClient(["--jira-url", "https://j.example.com", "claude"]), "claude");
  assert.equal(findClient(["--home", "x", "--jadx", "auto", "codex", "--dry-run"]), "codex");
  assert.equal(findClient(["--dry-run"]), undefined);
});
