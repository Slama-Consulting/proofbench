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
  const sha = shas[1]!;
  const culprit = addEvidence(inv, { kind: "execution", summary: "bisect culprit", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha, outcome: "culprit" } }).id;
  const good = addEvidence(inv, { kind: "execution", summary: "good", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha: shas[0]!, outcome: "good" } }).id;
  // As link_change records them.
  const mr = addEvidence(inv, { kind: "code_reading", summary: "Lead: MR !42 contains commit", source: "gitlab:merge_request", data: { sha, mr: { iid: 42, title: "t", description: "", sourceBranch: "feature/nul", state: "merged", url: "https://gitlab.example/x/-/merge_requests/42" } }, untrusted: true }).id;
  const ticket = addEvidence(inv, { kind: "code_reading", summary: "Lead: PROJ-7 is linked", source: "links:message", data: { sha, key: "PROJ-7", source: "message" }, untrusted: true }).id;
  // Text the agent wrote itself.
  const said = addEvidence(inv, { kind: "attestation", summary: "the user says MR !123, PROJ-9 on branch feature/x", source: "user", data: { statement: "MR !123 PROJ-9 feature/x" }, untrusted: false }).id;
  const date = execFileSync("git", ["show", "-s", "--format=%as", sha], { cwd: path, encoding: "utf8" }).trim();
  const root = mkdtempSync(join(tmpdir(), "rt-meta2-"));
  dirs.push(root);
  const verdict = (candidate: Partial<Verdict["candidates"][number]>): Verdict => ({
    origin: "PROVEN_REGRESSION",
    goodStateEvidenceId: good,
    candidates: [{ sha, evidenceIds: [culprit], ...candidate }],
    fixes: [],
    noProposedFixReason: "not asked",
    observed: ["o"],
    inferred: ["i"],
    unknown: ["u"],
  });
  const errors = async (v: Verdict) => {
    const r = await submitVerdict(inv, "app", v, { root: join(root, "inv"), worktreesDir: join(root, "wt") });
    return r.ok ? [] : r.errors.map((e) => e.split(":")[0]!);
  };
  return { culprit, mr, ticket, said, date, verdict, errors };
}

describe("verdict metadata, strictly from the tools", () => {
  it("does not take an MR, a ticket or a branch from text the agent wrote", async () => {
    const f = await fixture();
    for (const field of [{ mr: "!123" }, { ticket: "PROJ-9" }, { branch: "feature/x" }]) {
      expect(await f.errors(f.verdict({ ...field, evidenceIds: [f.culprit, f.said] })), JSON.stringify(field)).toContain("METADATA_NOT_IN_EVIDENCE");
    }
  });

  it("matches whole values, not a part of one", async () => {
    const f = await fixture();
    for (const field of [{ mr: "4" }, { mr: "!4" }, { ticket: "PROJ" }, { branch: "feature" }]) {
      expect(await f.errors(f.verdict({ ...field, evidenceIds: [f.culprit, f.mr, f.ticket] })), JSON.stringify(field)).toContain("METADATA_NOT_IN_EVIDENCE");
    }
  });

  it("accepts the values link_change returned", async () => {
    const f = await fixture();
    expect(await f.errors(f.verdict({ mr: "!42", ticket: "PROJ-7", branch: "feature/nul", evidenceIds: [f.culprit, f.mr, f.ticket] }))).toEqual([]);
    expect(await f.errors(f.verdict({ mr: "42", evidenceIds: [f.culprit, f.mr] }))).toEqual([]);
  });

  it("refuses a date with anything after it", async () => {
    const f = await fixture();
    expect(await f.errors(f.verdict({ date: `${f.date}, caused by !9` }))).toContain("DATE_NOT_COMMIT_DATE");
  });
});
