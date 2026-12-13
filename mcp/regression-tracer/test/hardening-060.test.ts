import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bisectAuto } from "../src/bisect.js";
import { fetchRefs } from "../src/fix.js";
import { git, gitEnv } from "../src/git.js";
import { addEvidence, createInvestigation, loadInvestigation, type Investigation } from "../src/investigation.js";
import { createBrowserProvider, LOGIN_MARKER } from "../src/jira-browser.js";
import { submitVerdict } from "../src/report.js";
import { readConfig } from "../src/repo.js";
import { closeSnapshots, openSnapshot } from "../src/snapshot.js";
import type { Verdict } from "../src/verdict.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

vi.setConfig({ testTimeout: 60_000 });

const NODE = process.execPath;
const posix = process.platform !== "win32";
const DAY = 24 * 3_600_000;

let outside: string;
const dirs: string[] = [];
const open: { inv: Investigation; base: string }[] = [];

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

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "rt060-"));
  dirs.push(d);
  return d;
}

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const slash = (p: string) => p.split("\\").join("/");

/** Node code that writes `mark` when it runs: what a planted filter or signing program would do. */
function marker(name: string): { script: string; mark: string } {
  const mark = join(outside, `${name}.ran`);
  const script = join(outside, `${name}.cjs`);
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(mark)}, "x"); process.stdin.pipe(process.stdout);\n`);
  return { script, mark };
}

/** A bisect over 4 commits (ok, ok, broken, broken) whose tested command is `command`. */
async function bisectWith(command: (dir: string) => string[]) {
  const commits = Array.from({ length: 4 }, (_, i) => ({ files: { "state.txt": i < 2 ? "ok\n" : "broken\n" }, message: `c${i}` }));
  const { path, shas } = await makeRepo({ commits });
  const inv = createInvestigation(tmp());
  inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
  const base = tmp();
  open.push({ inv, base });
  const snapshot = await openSnapshot(inv, "r1", shas[3]!, [], base);
  const step = await bisectAuto(inv, snapshot, shas[0]!, shas[3]!, command(tmp()), 60_000, undefined, base);
  return { step, path, shas, inv };
}

describe("the command the user approved runs as given", () => {
  it.runIf(posix)("accepts a shell at the head of an automatic bisect command", async () => {
    const { step, shas } = await bisectWith(() => ["sh", "-c", "grep -qx ok state.txt"]);
    expect(step.culprit).toBe(shas[2]);
  });
});

describe("the git shield", () => {
  it.runIf(posix)("never runs the repository's signing program", async () => {
    const { path } = await makeRepo({ commits: [{ files: { "a.txt": "1" }, message: "A" }] });
    const raw = sh(path, "cat-file", "commit", "HEAD").replace(/^(committer .*)$/m, "$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n iQ==\n -----END PGP SIGNATURE-----");
    writeFileSync(join(outside, "commit.txt"), `${raw}\n`);
    sh(path, "update-ref", "HEAD", sh(path, "hash-object", "-t", "commit", "-w", join(outside, "commit.txt")));
    const { script, mark } = marker("gpg");
    const program = join(outside, "gpg.sh");
    writeFileSync(program, `#!/bin/sh\n"${slash(NODE)}" "${slash(script)}" </dev/null\nexit 1\n`);
    chmodSync(program, 0o755);
    sh(path, "config", "log.showSignature", "true");
    sh(path, "config", "gpg.program", program);
    sh(path, "log", "-1");
    expect(existsSync(mark), "the planted program runs under a plain git").toBe(true);
    rmSync(mark);
    await git(path, ["show", "-s", "HEAD"]);
    await git(path, ["log", "-1", "--format=%H"]);
    expect(existsSync(mark)).toBe(false);
  });

  it("gives git none of the server's secrets", () => {
    vi.stubEnv("GITLAB_TOKEN", "glpat-0123456789abcdefghij");
    const passed = gitEnv();
    expect(passed.GITLAB_TOKEN).toBeUndefined();
    expect(passed.PATH ?? passed.Path).toBeDefined();
  });

  it("refuses a git subcommand it has not reviewed", async () => {
    const { path } = await makeRepo({ commits: [{ files: { "a.txt": "1" }, message: "A" }] });
    const r = await git(path, ["submodule", "update", "--init"]);
    expect(r.code).toBe(-1);
    expect(r.stderr).toMatch(/not reviewed/);
  });

  it("refuses to fetch when the repository's own config names a credential helper", async () => {
    const { path: other } = await makeRepo({ commits: [{ files: { "a.txt": "1" }, message: "A" }] });
    const { path } = await makeRepo({ commits: [{ files: { "b.txt": "1" }, message: "B" }] });
    sh(path, "remote", "add", "origin", other);
    sh(path, "config", "credential.helper", "!echo planted");
    const inv = createInvestigation(tmp());
    inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
    const r = await fetchRefs(inv, "r1");
    expect(r.ok).toBe(false);
    expect(r.output).toMatch(/credential\.helper/);
  });

  it.runIf(posix)("bisect_auto: control files are put back after each test, so a filter planted later never runs", async () => {
    const { script, mark } = marker("smudge");
    const included = join(outside, "included.cfg");
    const counter = join(outside, "runs");
    // First test: the config includes a harmless file (one-line form). Second test: only that file changes.
    const check = join(outside, "check.cjs");
    writeFileSync(check, `const fs = require("fs"); const path = require("path");
const common = require("child_process").execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
const n = fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8")) + 1 : 1;
fs.writeFileSync(${JSON.stringify(counter)}, String(n));
if (n === 1) {
  fs.writeFileSync(${JSON.stringify(included)}, "[core]\\n\\tabbrev = 12\\n");
  fs.appendFileSync(path.join(common, "config"), ${JSON.stringify(`[include] path = ${slash(included)}\n`)});
  fs.mkdirSync(path.join(common, "info"), { recursive: true });
  fs.writeFileSync(path.join(common, "info", "attributes"), "* filter=x\\n");
}
if (n === 2) fs.writeFileSync(${JSON.stringify(included)}, ${JSON.stringify(`[filter "x"]\n\tsmudge = "${slash(NODE)}" "${slash(script)}"\n`)});
process.exit(fs.readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);
`);
    const { step, shas, path } = await bisectWith(() => [NODE, check]);
    expect(existsSync(mark)).toBe(false);
    expect(step.culprit).toBe(shas[2]);
    expect(readFileSync(join(path, ".git", "config"), "utf8")).not.toContain("[include]");
  });
});

describe("verdict metadata is bound to the candidate's commit", () => {
  async function fixture() {
    const { path, shas } = await makeRepo({
      commits: [
        { files: { "a.txt": "1" }, message: "A" },
        { files: { "a.txt": "2" }, message: "B" },
      ],
    });
    const inv: Investigation = {
      id: randomUUID(),
      repos: [{ repoId: "app", path, forge: "gitlab", capabilities: { mrLookup: true, tickets: false }, misses: [] }],
      evidence: [],
      startMode: "exact_version",
      intermittent: false,
      snapshots: [],
      coverage: { examined: ["a.txt"], notExamined: ["module b"] },
    };
    const sha = shas[1]!;
    const culprit = addEvidence(inv, { kind: "execution", summary: "bisect culprit", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha, outcome: "culprit" } }).id;
    const good = addEvidence(inv, { kind: "execution", summary: "good", source: "test", data: { scenario: "s" }, untrusted: false, subject: { sha: shas[0]!, outcome: "good" } }).id;
    const mrOn = (onSha: string, iid: number, repoId = "app") =>
      addEvidence(inv, { kind: "code_reading", summary: `Lead: MR !${iid}`, source: "gitlab:merge_request", data: { sha: onSha, repoId, mr: { iid, title: "t", description: "", sourceBranch: `b${iid}`, state: "merged", url: "u" } }, untrusted: true }).id;
    const root = tmp();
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
    return { inv, sha, shas, culprit, mrOn, verdict, errors };
  }

  it("refuses an MR that link_change found on another commit", async () => {
    const f = await fixture();
    const other = f.mrOn(f.shas[0]!, 41);
    expect(await f.errors(f.verdict({ mr: "!41", evidenceIds: [f.culprit, other] }))).toContain("METADATA_NOT_IN_EVIDENCE");
  });

  it("refuses an MR found in another repository", async () => {
    const f = await fixture();
    const other = f.mrOn(f.sha, 43, "elsewhere");
    expect(await f.errors(f.verdict({ mr: "!43", evidenceIds: [f.culprit, other] }))).toContain("METADATA_NOT_IN_EVIDENCE");
  });

  it("refuses an MR that only announces a fix (claimedBy)", async () => {
    const f = await fixture();
    const announced = addEvidence(f.inv, {
      kind: "code_reading",
      summary: "Target main",
      source: `git cat-file blob ${f.sha.slice(0, 12)}:a.txt + git log`,
      data: { target: "main", kind: "branch", candidateFixes: [], claimedBy: [{ iid: 77, sourceBranch: "fix/x" }], repoId: "app", sha: f.sha, file: "a.txt", path: "a.txt", snippet: "2" },
      untrusted: true,
    }).id;
    expect(await f.errors(f.verdict({ mr: "!77", evidenceIds: [f.culprit, announced] }))).toContain("METADATA_NOT_IN_EVIDENCE");
    expect(await f.errors(f.verdict({ branch: "fix/x", evidenceIds: [f.culprit, announced] }))).toContain("METADATA_NOT_IN_EVIDENCE");
  });

  it("accepts the MR link_change found on that very commit", async () => {
    const f = await fixture();
    const mine = f.mrOn(f.sha, 42);
    expect(await f.errors(f.verdict({ mr: "!42", branch: "b42", evidenceIds: [f.culprit, mine] }))).toEqual([]);
  });
});

describe("an investigation reloaded without the seal", () => {
  async function onDisk(evidenceIds: string[]) {
    const { path, shas } = await makeRepo({
      commits: [
        { files: { "a.txt": "1" }, message: "A" },
        { files: { "a.txt": "2" }, message: "B" },
      ],
    });
    const root = tmp();
    const id = randomUUID();
    const kinds = [{ sha: shas[1]!, outcome: "culprit" }, { sha: shas[0]!, outcome: "good" }];
    const inv = {
      id,
      repos: [{ repoId: "app", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] }],
      evidence: evidenceIds.map((eid, i) => ({ id: eid, kind: "execution", summary: "s", source: "test", data: { scenario: "s" }, untrusted: false, subject: kinds[i % 2] })),
      startMode: "exact_version",
      intermittent: false,
      snapshots: [],
      coverage: { examined: ["a.txt"], notExamined: ["module b"] },
    };
    mkdirSync(join(root, "inv"), { recursive: true });
    writeFileSync(join(root, "inv", `${id}.json`), JSON.stringify(inv));
    return { id, root, shas };
  }

  it("refuses the file outright: neither its evidence nor its other fields can carry a verdict", async () => {
    const { id, root } = await onDisk(["E1", "E2"]);
    expect(() => loadInvestigation(id, join(root, "inv"))).toThrow(/not written by this server/);
  });
});

describe("the user config", () => {
  it.runIf(posix)("is refused when other users can write it: it picks the retrace program and the token's host", () => {
    const dir = tmp();
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ repos: {} }));
    chmodSync(configPath, 0o666);
    expect(() => readConfig(dir, configPath)).toThrow(/writable by other users/);
  });
});

describe("Jira session age", () => {
  function profile(marker: string | null): string {
    const dir = tmp();
    mkdirSync(join(dir, "Default", "Network"), { recursive: true });
    writeFileSync(join(dir, "Default", "Network", "Cookies"), "");
    if (marker !== null) writeFileSync(join(dir, LOGIN_MARKER), marker);
    return dir;
  }

  function launches(dir: string): Promise<boolean[]> {
    const seen: boolean[] = [];
    const chromium = {
      launchPersistentContext: async (_dir: string, o: { headless: boolean }) => {
        seen.push(o.headless);
        return {
          request: { get: async () => ({ ok: () => true, json: async () => ({ displayName: "the user" }) }) },
          newPage: async () => ({ goto: async () => undefined }),
          cookies: async () => [],
          close: async () => undefined,
        };
      },
    };
    const provider = createBrowserProvider({ profileDir: dir, importPlaywright: async () => ({ chromium }) as never, maxAgeMs: DAY, sleep: async () => undefined });
    return provider({ baseUrl: "https://jira.corp.example", loginTimeoutMs: 10_000, allowWindow: true }).then(() => seen);
  }

  it("treats a login dated in the future as expired", async () => {
    expect(await launches(profile(new Date(Date.now() + 365 * DAY).toISOString()))).toEqual([false]);
  });

  it("treats a session without a login marker as expired, whatever the date of its cookies", async () => {
    expect(await launches(profile(null))).toEqual([false]);
  });
});

describe("stop switch and audit log", () => {
  it("refuses to run the tested command while the stop file exists", async () => {
    writeFileSync(join(outside, "STOP"), "");
    await expect(bisectWith(() => [NODE, "-e", "0"])).rejects.toThrow(/stopped/i);
  });

  it("logs each commit the automatic bisect tests, with its command", async () => {
    const command = (dir: string) => {
      const check = join(dir, "check.cjs");
      writeFileSync(check, `process.exit(require("fs").readFileSync("state.txt", "utf8").startsWith("ok") ? 0 : 1);\n`);
      return [NODE, check];
    };
    const { shas } = await bisectWith(command);
    const entries = readFileSync(join(outside, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { server: string; action: string; detail: { sha?: string; command?: string[] } });
    const tests = entries.filter((x) => x.action === "bisect_auto");
    expect(tests.length).toBeGreaterThanOrEqual(2);
    expect(tests.every((x) => x.server === "regression-tracer" && x.detail.command?.[0] === NODE)).toBe(true);
    expect(tests.map((x) => x.detail.sha)).toEqual(expect.arrayContaining([shas[0], shas[3]]));
  });
});
