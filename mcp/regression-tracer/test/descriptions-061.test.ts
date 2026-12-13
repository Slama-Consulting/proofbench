import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, type Connected } from "./helpers/mcp.js";

let tmp: string;
let s: Connected;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "rt-desc-"));
  s = await connect({ root: join(tmp, "investigations"), worktreesDir: join(tmp, "worktrees"), configPath: join(tmp, "config.json") });
});

afterAll(async () => {
  await s.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("tool descriptions say what the server does", () => {
  it("bisect_auto: no shell refusal and no restore since 0.6.0, the code runs in the copy", async () => {
    const { tools } = await s.client.listTools();
    const text = tools.find((t) => t.name === "bisect_auto")!.description ?? "";
    expect(text).not.toMatch(/refused/i);
    expect(text).not.toMatch(/put back/i);
    expect(text).toMatch(/copy/i);
    expect(text).toMatch(/no sandbox/i);
  });
});
