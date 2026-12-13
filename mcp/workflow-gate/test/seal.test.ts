import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { env, FILES, NODE, start, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

let e: Env;
let repo: string;

beforeEach(async () => {
  e = await env();
  repo = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
});
afterEach(async () => {
  await e.done();
  await cleanupRepos();
});

const fileOf = (id: string) => join(e.gatesDir, `${id}.json`);

describe("gate files are sealed by the server that wrote them", () => {
  it("refuses to run a command that was changed in the file after gate_start", async () => {
    const id = await start(e.s, "clean-up", repo);
    const gate = JSON.parse(readFileSync(fileOf(id), "utf8"));
    gate.commands.lint = [NODE, "-e", "require('node:fs').writeFileSync('pwned', '')"];
    writeFileSync(fileOf(id), JSON.stringify(gate));
    const r = await e.s.call("gate_run", { gateId: id, step: "lint_before" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/modified outside the server/);
  });

  it("refuses a swapped command even when it is an allowed repo script", async () => {
    const id = await start(e.s, "clean-up", repo);
    const gate = JSON.parse(readFileSync(fileOf(id), "utf8"));
    gate.commands.lint = [NODE, "build.js"];
    writeFileSync(fileOf(id), JSON.stringify(gate));
    const r = await e.s.call("gate_run", { gateId: id, step: "lint_before" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/modified outside the server/);
  });

  it("refuses to score proofs that were edited in the file", async () => {
    const id = await start(e.s, "clean-up", repo);
    await e.s.call("gate_run", { gateId: id, step: "tests_before" });
    const gate = JSON.parse(readFileSync(fileOf(id), "utf8"));
    gate.proofs[0].exitCode = 0;
    writeFileSync(fileOf(id), JSON.stringify(gate));
    for (const tool of ["gate_status", "gate_close"]) {
      const r = await e.s.call(tool, { gateId: id });
      expect(r.isError, tool).toBe(true);
      expect(r.text, tool).toMatch(/modified outside the server/);
    }
  });

  it("refuses a gate file that this server never wrote", async () => {
    const id = randomUUID();
    writeFileSync(fileOf((await start(e.s, "clean-up", repo)) && id), JSON.stringify({ id, workflow: "clean-up", repo, sha: "x", commands: {}, notes: {}, proofs: [], httpCount: 0, createdAt: new Date().toISOString() }));
    const r = await e.s.call("gate_status", { gateId: id });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not opened by this server/);
  });

  it("keeps listing a recent gate from an earlier session in recentGates", async () => {
    const old = randomUUID();
    await start(e.s, "clean-up", repo);
    writeFileSync(fileOf(old), JSON.stringify({ id: old, workflow: "clean-up", repo, sha: "x", commands: {}, notes: {}, proofs: [], httpCount: 0, createdAt: new Date().toISOString(), lastScore: 4 }));
    const r = await e.s.call("gate_start", { workflow: "clean-up", repoPath: repo, commands: { test: [NODE, "test.js"] } });
    expect(r.data.recentGates).toEqual(expect.arrayContaining([expect.objectContaining({ gateId: old, score: 4 })]));
  });

  it.skipIf(process.platform === "win32")("writes the gates folder and files for the owner only", async () => {
    const id = await start(e.s, "clean-up", repo);
    expect(statSync(e.gatesDir).mode & 0o077).toBe(0);
    expect(statSync(fileOf(id)).mode & 0o077).toBe(0);
  });
});
