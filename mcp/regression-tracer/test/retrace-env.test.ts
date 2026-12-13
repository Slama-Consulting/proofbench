import { copyFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInvestigation } from "../src/investigation.js";
import { locateCode } from "../src/locate.js";
import { connect } from "./helpers/mcp.js";
import { cleanupRepos, makeRepo } from "./helpers/repo.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await cleanupRepos();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "rt-retrace-env-"));
  dirs.push(d);
  return d;
}

const KT = "package com.acme\nclass Foo { fun bar() {} }\n";

describe("retrace", () => {
  it("runs without the server's tokens in its environment", async () => {
    vi.stubEnv("GITLAB_TOKEN", "glpat-not-for-retrace-0123456789");
    vi.stubEnv("LINEAR_API_KEY", "lin_api_not_for_retrace_0123456789");
    const { path } = await makeRepo({ commits: [{ files: { "app/src/main/java/com/acme/Foo.kt": KT }, message: "c0" }] });
    const inv = createInvestigation(await tmp());
    inv.repos.push({ repoId: "r1", path, forge: "unknown", capabilities: { mrLookup: false, tickets: false }, misses: [] });
    const dir = await tmp();
    const exe = join(dir, process.platform === "win32" ? "retrace.exe" : "retrace");
    copyFileSync(process.execPath, exe);
    // The fake retrace resolves the frame only when it received no token.
    const mapping = join(dir, "mapping.js");
    await writeFile(mapping, 'if (process.env.GITLAB_TOKEN || process.env.LINEAR_API_KEY) process.exit(3); console.log("at com.acme.Foo.bar(Foo.kt:9)");\n');
    const cfg = join(dir, "config.json");
    await writeFile(cfg, JSON.stringify({ repos: { [path]: { retracePath: exe } } }));
    const r = await locateCode(inv, { path, repoId: "r1", ref: "HEAD" }, { trace: "at a.b.c(SourceFile:1)", mappingPath: mapping }, cfg);
    expect(r.hits).toEqual([{ file: "app/src/main/java/com/acme/Foo.kt", line: 9, via: "retrace" }]);
  });

  it("locate_code is not announced as read-only, since it can run the configured retrace", async () => {
    const root = await tmp();
    const s = await connect({ root, worktreesDir: join(root, "wt"), configPath: join(root, "config.json"), env: {} });
    const { tools } = await s.client.listTools();
    expect(tools.find((t) => t.name === "locate_code")!.annotations?.readOnlyHint).toBe(false);
    await s.close();
  });
});
