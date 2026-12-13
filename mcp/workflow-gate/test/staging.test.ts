import { chmodSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkTarget } from "../src/network.js";
import { env, FILES, start, type Env } from "./helpers/gate.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

let e: Env;
let repo: string;

beforeEach(async () => {
  e = await env();
  repo = (await makeRepo({ commits: [{ files: FILES, message: "init" }] })).path;
  writeFileSync(e.configPath, JSON.stringify({ repos: { [repo]: { stagingHosts: ["staging.example.com"] } } }));
});
afterEach(async () => {
  await e.done();
  await cleanupRepos();
});

const authorized = { commands: {}, authorizedBy: "the user authorizes these tests on staging" };

describe("staging hosts", () => {
  it("are frozen at gate_start and listed in its result", async () => {
    const r = await e.s.call("gate_start", { workflow: "security-audit", repoPath: repo, ...authorized });
    expect(r.data.stagingHosts).toEqual(["staging.example.com"]);
    writeFileSync(e.configPath, JSON.stringify({ repos: { [repo]: { stagingHosts: ["staging.example.com", "added.example.com"] } } }));
    const added = await e.s.call("gate_http", { gateId: r.data.gateId, method: "GET", url: "https://added.example.com/" });
    expect(added.isError).toBe(true);
    expect(added.text).toMatch(/not in the staging hosts frozen at gate_start/);
  });

  it("refuse a host whose name has a production label", () => {
    const hosts = ["api-prd.example.com", "live.example.com", "shop.production.example.com", "prod2.example.com"];
    for (const host of hosts) expect(() => checkTarget(`https://${host}/`, hosts), host).toThrow(/production/);
    expect(() => checkTarget("https://livechat.staging.example.com/", ["livechat.staging.example.com"])).not.toThrow();
  });

  it.skipIf(process.platform === "win32")("refuse a config.json that other users can write", async () => {
    chmodSync(e.configPath, 0o666);
    const r = await e.s.call("gate_start", { workflow: "security-audit", repoPath: repo, ...authorized });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/writable by other users/);
  });
});
