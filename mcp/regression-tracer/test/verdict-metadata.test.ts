import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addEvidence, type Investigation } from "../src/investigation.js";
import { submitVerdict } from "../src/report.js";
import type { Verdict } from "../src/verdict.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const dirs: string[] = [];
afterEach(async () => {
  await cleanupRepos();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function fixture() {
  const { path, shas } = await makeRepo({
    commits: [
      { files: { "a.txt": "1" }, message: "A" },
      { files: { "a.txt": "2" }, message: "B" },
    ],
  });
  const inv: Investigation = {
    id: randomUUID(),
    repos: [{ repoId: "app", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] }],
    evidence: [],
    startMode: "exact_version",
    intermittent: false,
    snapshots: [],
    coverage: { examined: ["a.txt"], notExamined: ["module b"] },
  };
  const culprit = addEvidence(inv, { kind: "execution", summary: "bisect culprit", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha: shas[1]!, outcome: "culprit" } }).id;
  const good = addEvidence(inv, { kind: "execution", summary: "good", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha: shas[0]!, outcome: "good" } }).id;
  const links = addEvidence(inv, { kind: "code_reading", summary: "Lead: MR !42 for PROJ-7", source: "gitlab:merge_request", data: { sha: shas[1]!, mr: { iid: 42, sourceBranch: "feature/nul" }, key: "PROJ-7" }, untrusted: true }).id;
  const date = execFileSync("git", ["show", "-s", "--format=%as", shas[1]!], { cwd: path, encoding: "utf8" }).trim();
  const root = mkdtempSync(join(tmpdir(), "rt-meta-"));
  dirs.push(root);
  const verdict = (candidate: Partial<Verdict["candidates"][number]>, fixes: Verdict["fixes"] = []): Verdict => ({
    origin: "PROVEN_REGRESSION",
    goodStateEvidenceId: good,
    candidates: [{ sha: shas[1]!, evidenceIds: [culprit], ...candidate }],
    fixes,
    noProposedFixReason: "not asked",
    observed: ["o"],
    inferred: ["i"],
    unknown: ["u"],
  });
  const errors = async (v: Verdict) => {
    const r = await submitVerdict(inv, "app", v, { root: join(root, "inv"), worktreesDir: join(root, "wt") });
    return r.ok ? [] : r.errors.map((e) => e.split(":")[0]!);
  };
  return { culprit, links, date, verdict, errors };
}

describe("verdict metadata comes from the evidence", () => {
  it("refuses an MR, a ticket or a branch that no cited evidence contains", async () => {
    const f = await fixture();
    for (const field of [{ mr: "!999" }, { ticket: "PROJ-404" }, { branch: "feature/invented" }]) {
      expect(await f.errors(f.verdict(field)), JSON.stringify(field)).toContain("METADATA_NOT_IN_EVIDENCE");
    }
  });

  it("accepts them when a cited evidence contains them", async () => {
    const f = await fixture();
    expect(await f.errors(f.verdict({ mr: "!42", ticket: "PROJ-7", branch: "feature/nul", evidenceIds: [f.culprit, f.links] }))).toEqual([]);
  });

  it("refuses a date that is not the culprit's commit date, accepts the real one", async () => {
    const f = await fixture();
    expect(await f.errors(f.verdict({ date: "1999-01-01" }))).toContain("DATE_NOT_COMMIT_DATE");
    expect(await f.errors(f.verdict({ date: f.date }))).toEqual([]);
  });

  it("refuses a ticket on a fix line that its evidence does not contain", async () => {
    const f = await fixture();
    const v = f.verdict({}, [{ target: "main", status: "FIX_ANNOUNCED", ticket: "PROJ-404", evidenceIds: [f.links] }]);
    expect(await f.errors(v)).toContain("METADATA_NOT_IN_EVIDENCE");
  });
});
