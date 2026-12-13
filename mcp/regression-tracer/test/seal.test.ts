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

  it("refuses an investigation it did not write: an investigation does not survive a restart", () => {
    const root = join(tmp(), "inv");
    const id = writtenElsewhere(root, 2);
    expect(() => loadInvestigation(id, root)).toThrow(/not written by this server/);
  });

  it.skipIf(process.platform === "win32")("writes the investigations folder and files for the owner only", () => {
    const root = join(tmp(), "inv");
    const inv = createInvestigation(root);
    expect(statSync(root).mode & 0o077).toBe(0);
    expect(statSync(fileOf(root, inv.id)).mode & 0o077).toBe(0);
  });
});
