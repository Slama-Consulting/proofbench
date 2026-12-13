import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bisectAuto } from "../src/bisect.js";
import { glabToken } from "../src/gitlab.js";
import { addEvidence, createInvestigation, loadInvestigation, type Evidence, type Investigation } from "../src/investigation.js";
import { createBrowserProvider } from "../src/jira-browser.js";
import { submitVerdict } from "../src/report.js";
import { closeSnapshots, openSnapshot } from "../src/snapshot.js";
import type { FixLine, Verdict } from "../src/verdict.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const NODE = process.execPath;
const posix = process.platform !== "win32";
let outside: string;
const dirs: string[] = [];
const open: { inv: Investigation; base: string }[] = [];

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "rt060b-"));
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
  for (const { inv, base } of open.splice(0)) await closeSnapshots(inv, base);
  await cleanupRepos();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("an investigation file this server did not write", () => {
  it("is refused outright, whatever it says about itself", () => {
    const root = tmp();
    const id = randomUUID();
    const inv = { id, repos: [], evidence: [], startMode: null, intermittent: false, snapshots: [], coverage: { examined: [], notExamined: [] }, unsealed: { at: "x", evidenceCount: "x" } };
    writeFileSync(join(root, `${id}.json`), JSON.stringify(inv));
    expect(() => loadInvestigation(id, root)).toThrow(/not written by this server/);
  });
});

describe("a fix line's MR is the MR of the fix", () => {
  /** A, B, C (culprit), D (the fix) on main; check_fix read main and found D. */
  async function fixture() {
    const { path, shas } = await makeRepo({
      commits: ["1", "2", "3", "4"].map((c, i) => ({ files: { "a.txt": c }, message: "ABCD"[i]! })),
    });
    const inv: Investigation = {
      id: randomUUID(),
      repos: [{ repoId: "app", path, forge: "gitlab", capabilities: { mrLookup: true, tickets: false }, misses: [] }],
      evidence: [],
      startMode: "exact_version",
      intermittent: false,
      snapshots: [],
      coverage: { examined: ["a.txt", "target:main"], notExamined: ["module b"] },
      fixQuery: JSON.stringify(["app", "a.txt", "bad()"]),
    };
    const ev = (e: Omit<Evidence, "id">) => addEvidence(inv, e).id;
    const culprit = ev({ kind: "execution", summary: "culprit", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha: shas[2]!, outcome: "culprit" } });
    const good = ev({ kind: "execution", summary: "good", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha: shas[1]!, outcome: "good" } });
    const reading = ev({
      kind: "code_reading",
      summary: "Target main",
      source: `git cat-file blob ${shas[3]!.slice(0, 12)}:a.txt + git log`,
      data: { repoId: "app", target: "main", kind: "branch", sha: shas[3], file: "a.txt", path: "a.txt", snippet: "bad()", faultyCodePresent: false, containsCulprit: true, culprit: shas[2], candidateFixes: [{ sha: shas[3], subject: "D", via: "history" }], claimedBy: [] },
      untrusted: true,
    });
    const mrOn = (sha: string, iid: number, state = "merged") =>
      ev({ kind: "code_reading", summary: `Lead: MR !${iid}`, source: "gitlab:merge_request", data: { sha, repoId: "app", mr: { iid, title: "t", description: "", sourceBranch: `b${iid}`, state, url: "u" } }, untrusted: true });
    const root = tmp();
    const verdict = (fix: FixLine): Verdict => ({
      origin: "PROVEN_REGRESSION",
      goodStateEvidenceId: good,
      candidates: [{ sha: shas[2]!, evidenceIds: [culprit] }],
      fixes: [fix],
      noProposedFixReason: "already fixed on main",
      observed: ["o"],
      inferred: ["i"],
      unknown: ["u"],
    });
    const metadataErrors = async (fix: FixLine) => {
      const r = await submitVerdict(inv, "app", verdict(fix), { root: join(root, "inv"), worktreesDir: join(root, "wt") });
      return r.ok ? [] : r.errors.map((e) => e.split(":")[0]!).filter((e) => e.startsWith("METADATA"));
    };
    return { shas, ev, reading, mrOn, metadataErrors };
  }

  it("refuses the MR of a commit check_fix did not find as the fix, even one the target contains", async () => {
    const f = await fixture();
    const first = f.mrOn(f.shas[0]!, 6);
    const culprits = f.mrOn(f.shas[2]!, 7);
    expect(await f.metadataErrors({ target: "main", status: "FIX_PRESENT_UNTESTED", mr: "!6", evidenceIds: [f.reading, first] })).not.toEqual([]);
    expect(await f.metadataErrors({ target: "main", status: "FIX_PRESENT_UNTESTED", mr: "!7", evidenceIds: [f.reading, culprits] })).not.toEqual([]);
  });

  it("refuses an MR that is not merged as the fix present on a target", async () => {
    const f = await fixture();
    const opened = f.mrOn(f.shas[3]!, 8, "opened");
    expect(await f.metadataErrors({ target: "main", status: "FIX_PRESENT_UNTESTED", mr: "!8", evidenceIds: [f.reading, opened] })).not.toEqual([]);
  });

  it("accepts the merged MR of the fix commit check_fix found", async () => {
    const f = await fixture();
    const mine = f.mrOn(f.shas[3]!, 5);
    expect(await f.metadataErrors({ target: "main", status: "FIX_PRESENT_UNTESTED", mr: "!5", evidenceIds: [f.reading, mine] })).toEqual([]);
  });

  it("accepts the open MR that announces a fix, on its own FIX_ANNOUNCED line", async () => {
    const f = await fixture();
    const announced = f.ev({ kind: "code_reading", summary: "Lead: open MR !88", source: "gitlab:merge_requests?state=opened", data: { repoId: "app", mr: { iid: 88, title: "fix", description: "", sourceBranch: "fix/x", state: "opened", url: "u" } }, untrusted: true });
    expect(await f.metadataErrors({ target: "!88", status: "FIX_ANNOUNCED", mr: "!88", evidenceIds: [announced] })).toEqual([]);
  });
});

describe("the stop switch covers the Jira browser", () => {
  it("opens no browser, not even headless, while the stop file exists", async () => {
    writeFileSync(join(outside, "STOP"), "");
    let launched = 0;
    const chromium = { launchPersistentContext: async () => { launched++; throw new Error("no"); } };
    const provider = createBrowserProvider({ profileDir: tmp(), importPlaywright: async () => ({ chromium }) as never, sleep: async () => undefined });
    const r = await provider({ baseUrl: "https://jira.corp.example", loginTimeoutMs: 1_000, allowWindow: true });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toMatch(/stopped/i);
    expect(launched).toBe(0);
  });
});

describe("programs the server starts get none of its other secrets", () => {
  it.runIf(posix)("glab does not receive the Jira token", async () => {
    const glab = join(outside, "glab");
    writeFileSync(glab, `#!/bin/sh\nprintf '%s' "\${JIRA_API_TOKEN:-none}"\n`);
    chmodSync(glab, 0o755);
    vi.stubEnv("GLAB_PATH", glab);
    vi.stubEnv("JIRA_API_TOKEN", "jira-secret-0123456789");
    expect(await glabToken("gitlab.corp.example")).toBe("none");
  });
});

describe("what the tested code leaves running", () => {
  it.runIf(posix)("is stopped when the test ends", async () => {
    const commits = Array.from({ length: 4 }, (_, i) => ({ files: { "state.txt": i < 2 ? "ok\n" : "broken\n" }, message: `c${i}` }));
    const { path, shas } = await makeRepo({ commits });
    const inv = createInvestigation(tmp());
    inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
    const base = tmp();
    open.push({ inv, base });
    const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
    const mark = join(outside, "late.ran");
    const later = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(mark)}, "x"), 1500)`;
    const check = join(tmp(), "check.cjs");
    writeFileSync(check, `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(later)}], { stdio: "ignore" }).unref();
process.exit(require("fs").readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);
`);
    const step = await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, [NODE, check], 60_000, undefined, base);
    expect(step.culprit).toBe(shas[2]);
    await new Promise((done) => setTimeout(done, 2500));
    expect(existsSync(mark)).toBe(false);
  });
});

