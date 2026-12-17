// The authorization of network tests is the user's: the server asks them itself when the client can show a form,
// instead of trusting a sentence the agent wrote. Without that capability the gate opens, marked as reported by
// the agent, and the report says so.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server.js";
import { FILES } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const SENTENCE = "the user authorizes these tests on staging";
let t: string;
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), "wgauth-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  vi.unstubAllEnvs();
  await cleanupRepos();
  rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A real client; with `answer`, it declares form elicitation and gives that answer to every request. */
async function connectWith(answer?: ElicitResult) {
  const server = createServer({ gatesDir: join(t, "gates"), worktreesDir: join(t, "wt"), configPath: join(t, "config.json") });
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
  const repo = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
  const open = async (extra: Record<string, unknown> = { authorizedBy: SENTENCE }) => {
    const r = await client.callTool({ name: "gate_start", arguments: { workflow: "security-audit", repoPath: repo, commands: {}, ...extra } });
    const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
    let data: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { isError: r.isError === true, data, text };
  };
  const close = async (gateId: string) => {
    const r = await client.callTool({ name: "gate_close", arguments: { gateId } });
    return JSON.parse((r.content as { text: string }[])[0]!.text);
  };
  return { open, close, asked };
}

describe("authorization of network tests", () => {
  it("the_server_asks_the_user_and_records_their_confirmation", async () => {
    const c = await connectWith({ action: "accept", content: { confirmed: true } });
    const r = await c.open();
    expect(r.isError, r.text).toBe(false);
    expect(r.data.networkConsent).toBe("user");
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]).toContain(SENTENCE);
    const report = readFileSync((await c.close(r.data.gateId)).reportPath, "utf8");
    expect(report).toContain("confirmed by the user");
  });

  it.each<ElicitResult>([
    { action: "decline" },
    { action: "cancel" },
    { action: "accept", content: { confirmed: false } },
  ])("an_answer_other_than_a_confirmation_opens_no_gate %j", async (answer) => {
    const c = await connectWith(answer);
    const r = await c.open();
    expect(r.isError).toBe(true);
    expect(r.text).toContain("did not confirm");
  });

  it("without_elicitation_the_gate_opens_marked_reported_by_the_agent", async () => {
    const c = await connectWith();
    const r = await c.open();
    expect(r.isError, r.text).toBe(false);
    expect(r.data.networkConsent).toBe("agent");
    const report = readFileSync((await c.close(r.data.gateId)).reportPath, "utf8");
    expect(report).toContain("not confirmed by the user");
  });

  it("a_gate_without_network_tests_asks_nothing", async () => {
    const c = await connectWith({ action: "decline" });
    const r = await c.open({});
    expect(r.isError, r.text).toBe(false);
    expect(r.data.networkConsent).toBeUndefined();
    expect(c.asked).toHaveLength(0);
  });
});
