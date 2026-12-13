import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addEvidence, type Evidence, type Investigation } from "../src/investigation.js";
import { submitVerdict } from "../src/report.js";
import type { FixLine, Verdict } from "../src/verdict.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "rt060c-"));
  dirs.push(d);
  return d;
}

beforeEach(() => {
  const outside = tmp();
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(outside, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(outside, "STOP"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupRepos();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("an MR that announces a fix belongs to one repository", () => {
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

  const announcement = (f: Awaited<ReturnType<typeof fixture>>, repoId?: string) =>
    f.ev({ kind: "code_reading", summary: "Lead: open MR !88", source: "gitlab:merge_requests?state=opened", data: { ...(repoId ? { repoId } : {}), mr: { iid: 88, title: "fix", description: "", sourceBranch: "fix/x", state: "opened", url: "u" } }, untrusted: true });

  it("refuses an announcement found in another repository, or that does not say which", async () => {
    const f = await fixture();
    expect(await f.metadataErrors({ target: "!88", status: "FIX_ANNOUNCED", mr: "!88", evidenceIds: [announcement(f, "elsewhere")] })).not.toEqual([]);
    expect(await f.metadataErrors({ target: "!88", status: "FIX_ANNOUNCED", mr: "!88", evidenceIds: [announcement(f)] })).not.toEqual([]);
  });

  it("accepts the announcement found in this repository", async () => {
    const f = await fixture();
    expect(await f.metadataErrors({ target: "!88", status: "FIX_ANNOUNCED", mr: "!88", evidenceIds: [announcement(f, "app")] })).toEqual([]);
  });
});
