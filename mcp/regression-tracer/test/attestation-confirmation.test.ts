// An attestation is "the user's word": the server asks the user itself when the client can show a form, instead of
// trusting the agent to report it. Without that capability the attestation is kept, marked as reported by the agent.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { loadInvestigation } from "../src/investigation.js";
import { createServer } from "../src/server.js";
import { cleanupRepos, makeRepo, type RepoSpec } from "./helpers/repo.js";

const specs = (): RepoSpec => ({
  commits: [
    { files: { "a.kt": "return a + b\n" }, message: "feat: total", tag: "v1" },
    { files: { "a.kt": "return a - b\n" }, message: "fix: total" },
    { files: { "b.kt": "x\n" }, message: "docs: b", tag: "v2" },
    { files: { "c.kt": "y\n" }, message: "docs: c" },
  ],
});

const tmp = mkdtempSync(join(tmpdir(), "rt-attest-"));
const root = join(tmp, "investigations");
const worktreesDir = join(tmp, "worktrees");
const closers: (() => Promise<void>)[] = [];

/** A real client; with `answer`, it declares form elicitation and gives that answer to every request. */
async function connectWith(answer?: ElicitResult) {
  const server = createServer({ root, worktreesDir, configPath: join(tmp, "config.json"), env: {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" }, answer ? { capabilities: { elicitation: { form: {} } } } : {});
  const asked: string[] = [];
  if (answer) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params.message);
      return answer;
    });
  }
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  closers.push(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
    let data: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { isError: r.isError === true, data, text };
  };
  const { path, shas } = await makeRepo(specs());
  const opened = await call("resolve_repo", { path });
  return { call, asked, shas, id: opened.data.investigationId as string, repoId: opened.data.repo.repoId as string };
}

const tested = (c: { id: string; repoId: string; shas: string[] }) => ({
  investigationId: c.id, repoId: c.repoId, sha: c.shas[0], statement: "works on v1", version: "v1", kind: "tested", outcome: "good",
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  await cleanupRepos();
});

afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("attestations confirmed by the user", () => {
  it("without_elicitation_the_attestation_is_marked_reported_by_the_agent", async () => {
    const c = await connectWith();
    const r = await c.call("record_attestation", tested(c));
    expect(r.isError, r.text).toBe(false);
    expect(r.data.confirmation).toBe("agent");
  });

  it("the_server_asks_the_user_and_records_their_confirmation", async () => {
    const c = await connectWith({ action: "accept", content: { confirmed: true } });
    const r = await c.call("record_attestation", tested(c));
    expect(r.isError, r.text).toBe(false);
    expect(r.data.confirmation).toBe("user");
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]).toContain("works on v1");
  });

  it.each<ElicitResult>([
    { action: "decline" },
    { action: "cancel" },
    { action: "accept", content: { confirmed: false } },
  ])("an_answer_other_than_a_confirmation_records_nothing %j", async (answer) => {
    const c = await connectWith(answer);
    const r = await c.call("record_attestation", tested(c));
    expect(r.isError).toBe(true);
    expect(r.text).toContain("did not confirm");
    expect(loadInvestigation(c.id, root).evidence).toHaveLength(0);
  });

  it("a_bisect_answer_the_user_declines_is_not_recorded", async () => {
    const c = await connectWith({ action: "decline" });
    const snap = await c.call("open_snapshot", { investigationId: c.id, repoId: c.repoId, ref: "v2" });
    const inSnapshot = { investigationId: c.id, snapshotPath: snap.data.path };
    const started = await c.call("bisect_start", { ...inSnapshot, good: c.shas[0], bad: c.shas[3], scenario: "open the cart", reuseAnswers: false });
    expect(started.isError, started.text).toBe(false);
    const r = await c.call("bisect_answer", { ...inSnapshot, answer: "bad", expectedSha: started.data.testSha });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("did not confirm");
    expect(loadInvestigation(c.id, root).evidence.filter((e) => e.kind === "attestation")).toHaveLength(0);
    await c.call("bisect_abort", inSnapshot);
  });

  it("a_confirmed_bisect_answer_says_so", async () => {
    const c = await connectWith({ action: "accept", content: { confirmed: true } });
    const snap = await c.call("open_snapshot", { investigationId: c.id, repoId: c.repoId, ref: "v2" });
    const inSnapshot = { investigationId: c.id, snapshotPath: snap.data.path };
    const started = await c.call("bisect_start", { ...inSnapshot, good: c.shas[0], bad: c.shas[3], scenario: "open the cart", reuseAnswers: false });
    const r = await c.call("bisect_answer", { ...inSnapshot, answer: "bad", expectedSha: started.data.testSha });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.evidence[0]).toMatchObject({ kind: "attestation", confirmation: "user" });
    expect(c.asked[0]).toContain(started.data.testSha);
    await c.call("bisect_abort", inSnapshot);
  });
});

describe("a culprit written from reused answers", () => {
  /** Bisects v1..last by asking the user, then starts again reusing those answers: the culprit waits for bisect_confirm. */
  async function pendingCulprit(decide: (message: string) => ElicitResult) {
    const server = createServer({ root, worktreesDir, configPath: join(tmp, "config.json"), env: {} });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" }, { capabilities: { elicitation: { form: {} } } });
    const asked: string[] = [];
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      asked.push(request.params.message);
      return decide(request.params.message);
    });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    closers.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
      let data: any; // eslint-disable-line @typescript-eslint/no-explicit-any
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      return { isError: r.isError === true, data, text };
    };
    const commits = Array.from({ length: 4 }, (_, i) => ({ files: { "state.txt": i < 2 ? "ok\n" : "broken\n" }, message: `c${i}` }));
    const { path, shas } = await makeRepo({ commits });
    const opened = await call("resolve_repo", { path });
    const id = opened.data.investigationId as string;
    // Answers are reused only once the bug is known to be reproducible every time.
    const steady = await call("record_attestation", {
      investigationId: id, statement: "the bug happens every time", version: "c3", kind: "asserted", intermittent: false,
    });
    expect(steady.isError, steady.text).toBe(false);
    const snap = await call("open_snapshot", { investigationId: id, repoId: opened.data.repo.repoId, ref: shas[3] });
    const inSnapshot = { investigationId: id, snapshotPath: snap.data.path };
    const range = { ...inSnapshot, good: shas[0], bad: shas[3], scenario: "open the cart" };
    let step = await call("bisect_start", { ...range, reuseAnswers: false });
    while (step.data.testSha) {
      const state = readFileSync(join(snap.data.path, "state.txt"), "utf8");
      step = await call("bisect_answer", { ...inSnapshot, answer: state.startsWith("ok") ? "good" : "bad", expectedSha: step.data.testSha });
      expect(step.isError, step.text).toBe(false);
    }
    expect(step.data.culprit).toBe(shas[2]);
    const again = await call("bisect_start", { ...range, reuseAnswers: true });
    expect(again.data.pendingCulprit, again.text).toBe(shas[2]);
    asked.length = 0;
    const culprits = () => loadInvestigation(id, root).evidence.filter((e) => e.subject?.outcome === "culprit" && !e.superseded);
    return { call, asked, inSnapshot, culprit: shas[2]!, culprits };
  }

  it("bisect_confirm_asks_the_user_and_a_refusal_writes_no_culprit", async () => {
    let refuse = false;
    const c = await pendingCulprit(() => (refuse ? { action: "decline" } : { action: "accept", content: { confirmed: true } }));
    const before = c.culprits().length;
    refuse = true;
    const r = await c.call("bisect_confirm", { ...c.inSnapshot, expectedCulprit: c.culprit });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("did not confirm");
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]).toContain(c.culprit);
    expect(c.culprits()).toHaveLength(before);
  });

  it("a_confirmed_culprit_says_so", async () => {
    const c = await pendingCulprit(() => ({ action: "accept", content: { confirmed: true } }));
    const r = await c.call("bisect_confirm", { ...c.inSnapshot, expectedCulprit: c.culprit });
    expect(r.isError, r.text).toBe(false);
    expect(c.asked).toHaveLength(1);
    expect(c.culprits().at(-1)).toMatchObject({ subject: { sha: c.culprit }, confirmation: "user" });
  });
});
