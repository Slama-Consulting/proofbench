import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addEvidence, createInvestigation, loadInvestigation, saveInvestigation, type Investigation } from "../src/investigation.js";
import { submitVerdict } from "../src/report.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const dirs: string[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "rt-seal-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await cleanupRepos();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const fileOf = (root: string, id: string) => join(root, `${id}.json`);

/** What another process, or this server before a restart, would have left on disk. */
function writtenElsewhere(root: string, evidenceCount: number): string {
  const id = randomUUID();
  mkdirSync(root, { recursive: true });
  const inv: Investigation = { id, repos: [], evidence: [], startMode: null, intermittent: null, snapshots: [], coverage: { examined: [], notExamined: [] } };
  for (let i = 0; i < evidenceCount; i++) addEvidence(inv, { kind: "execution", summary: `e${i}`, source: "test", data: null, untrusted: false });
  writeFileSync(fileOf(root, id), JSON.stringify(inv));
  return id;
}

describe("investigation files are sealed by the server that wrote them", () => {
  it("refuses an investigation whose file was edited while the server runs", () => {
    const root = join(tmp(), "inv");
    const inv = createInvestigation(root);
    const onDisk = JSON.parse(readFileSync(fileOf(root, inv.id), "utf8"));
    onDisk.intermittent = false;
    writeFileSync(fileOf(root, inv.id), JSON.stringify(onDisk));
    expect(() => loadInvestigation(inv.id, root)).toThrow(/modified outside the server/);
  });

  it("reloads an investigation it did not write, marks it unsealed, then seals it", () => {
    const root = join(tmp(), "inv");
    const id = writtenElsewhere(root, 2);
    const inv = loadInvestigation(id, root);
    expect(inv.unsealed).toMatchObject({ evidenceCount: 2 });
    const onDisk = JSON.parse(readFileSync(fileOf(root, id), "utf8"));
    onDisk.evidence = [];
    writeFileSync(fileOf(root, id), JSON.stringify(onDisk));
    expect(() => loadInvestigation(id, root)).toThrow(/modified outside the server/);
  });

  it("keeps the largest unsealed evidence count across several reloads", () => {
    const root = join(tmp(), "inv");
    const id = writtenElsewhere(root, 3);
    const inv = loadInvestigation(id, root);
    addEvidence(inv, { kind: "execution", summary: "later", source: "test", data: null, untrusted: false });
    saveInvestigation(inv, root);
    expect(loadInvestigation(id, root).unsealed).toMatchObject({ evidenceCount: 3 });
  });

  it("says in the report which evidence was not protected", async () => {
    const { path, shas } = await makeRepo({
      commits: [
        { files: { "a.txt": "1" }, message: "A" },
        { files: { "a.txt": "2" }, message: "B" },
      ],
    });
    const root = tmp();
    const inv: Investigation = {
      id: randomUUID(),
      repos: [{ repoId: "app", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] }],
      evidence: [],
      startMode: "exact_version",
      intermittent: false,
      snapshots: [],
      coverage: { examined: ["a.txt"], notExamined: ["module b"] },
      unsealed: { at: "2026-12-13T10:00:00.000Z", evidenceCount: 2 },
    };
    const culprit = addEvidence(inv, { kind: "execution", summary: "bad", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha: shas[1]!, outcome: "culprit" } }).id;
    const good = addEvidence(inv, { kind: "execution", summary: "good", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha: shas[0]!, outcome: "good" } }).id;
    const r = await submitVerdict(inv, "app", {
      origin: "PROVEN_REGRESSION",
      goodStateEvidenceId: good,
      candidates: [{ sha: shas[1]!, evidenceIds: [culprit] }],
      fixes: [],
      noProposedFixReason: "not asked",
      observed: ["o"],
      inferred: ["i"],
      unknown: ["u"],
    }, { root: join(root, "inv"), worktreesDir: join(root, "wt") });
    if (!r.ok) throw new Error(r.errors.join(", "));
    expect(readFileSync(r.markdownPath, "utf8")).toMatch(/E1–E2 .*without the server's seal/);
  });

  it.skipIf(process.platform === "win32")("writes the investigations folder and files for the owner only", () => {
    const root = join(tmp(), "inv");
    const inv = createInvestigation(root);
    expect(statSync(root).mode & 0o077).toBe(0);
    expect(statSync(fileOf(root, inv.id)).mode & 0o077).toBe(0);
  });
});
