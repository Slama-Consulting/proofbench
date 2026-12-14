import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliRunner } from "../src/cli.js";
import { fakeFetch, tmpDir } from "./helpers/fake.js";
import { connect } from "./helpers/mcp.js";

let t: string;
beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), "docs070-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(t, { recursive: true, force: true });
});

const README = { version: "1.4.0", license: "MIT", readme: "# widgets" };

function setup() {
  const f = fakeFetch({ "https://registry.npmjs.org/widgets/latest": README });
  const ran: string[] = [];
  const runner: CliRunner = async (file) => {
    ran.push(file);
    return { stdout: "usage: git", stderr: "", code: 0, timedOut: false, overflow: false };
  };
  return { f, ran, connected: connect({ fetchFn: f.fn, cacheDir: tmpDir(), minIntervalMs: 0, runner }) };
}

const auditLines = () => readFileSync(join(t, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { server: string; action: string });

describe("docs-lookup goes through the stop switch and the audit log", () => {
  it("sends no request and runs no help while the stop file exists", async () => {
    writeFileSync(join(t, "STOP"), "");
    const { f, ran, connected } = setup();
    const c = await connected;
    const resolved = await c.call("docs_resolve", { ecosystem: "npm", name: "widgets" });
    expect(resolved.text).toMatch(/stopped/i);
    expect(f.calls).toHaveLength(0);
    const help = await c.call("docs_cli_help", { tool: "git", args: ["--help"] });
    expect(help.isError).toBe(true);
    expect(help.text).toMatch(/stopped/i);
    expect(ran).toHaveLength(0);
  });

  it("writes an audit line for each request and each help it runs", async () => {
    const { connected } = setup();
    const c = await connected;
    await c.call("docs_resolve", { ecosystem: "npm", name: "widgets" });
    await c.call("docs_cli_help", { tool: "git", args: ["--help"] });
    const lines = auditLines();
    expect(lines.filter((l) => l.server === "docs-lookup").map((l) => l.action)).toEqual(expect.arrayContaining(["http_get", "cli_help"]));
  });
});

describe("tool descriptions", () => {
  it("every tool says what it is not for", async () => {
    const c = await setup().connected;
    const { tools } = await c.client.listTools();
    for (const tool of tools) expect(tool.description, tool.name).toMatch(/(^|\. )Not /);
  });
});
