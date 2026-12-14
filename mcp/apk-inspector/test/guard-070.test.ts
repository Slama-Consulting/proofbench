import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server.js";
import { cleanupTmp } from "./helpers/fixtures.js";
import { serviceApk } from "./helpers/svc.js";

const posix = process.platform !== "win32";
let t: string;

beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), "apk070-"));
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(t, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(t, "STOP"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(t, { recursive: true, force: true });
  cleanupTmp();
});

/** A jadx that only leaves a mark that it ran. */
function fakeJadx(): { exe: string; ran: string } {
  const exe = join(t, "jadx");
  const ran = join(t, "ran");
  writeFileSync(exe, `#!/bin/sh\ntouch "${ran}"\nexit 0\n`);
  chmodSync(exe, 0o755);
  return { exe, ran };
}

async function connectWith(env: NodeJS.ProcessEnv) {
  const server = createServer(env);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

async function decompile(client: Client, path: string): Promise<{ isError: boolean; text: string }> {
  const r = await client.callTool({ name: "apk_decompile", arguments: { path, class: "com.example.app.Base" } });
  return { isError: r.isError === true, text: (r.content as { text: string }[]).map((x) => x.text).join("\n") };
}

describe("apk_decompile goes through the stop switch and the audit log", () => {
  it.runIf(posix)("starts no jadx while the stop file exists", async () => {
    const f = fakeJadx();
    writeFileSync(join(t, "STOP"), "");
    const client = await connectWith({ APK_INSPECTOR_JADX: f.exe });
    const r = await decompile(client, serviceApk({ check: "none" }).path);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/stopped/i);
    expect(existsSync(f.ran)).toBe(false);
  });

  it.runIf(posix)("writes an audit line before jadx runs", async () => {
    const f = fakeJadx();
    const client = await connectWith({ APK_INSPECTOR_JADX: f.exe });
    await decompile(client, serviceApk({ check: "none" }).path);
    const line = JSON.parse(readFileSync(join(t, "audit.log"), "utf8").trim().split("\n").pop()!);
    expect(line).toMatchObject({ server: "apk-inspector", action: "jadx" });
  });
});

describe("tool descriptions", () => {
  it.runIf(posix)("every tool says what it is not for", async () => {
    const client = await connectWith({ APK_INSPECTOR_JADX: fakeJadx().exe });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(15);
    for (const tool of tools) expect(tool.description, tool.name).toMatch(/(^|\. )Not /);
  });
});
