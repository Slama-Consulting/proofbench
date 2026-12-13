import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLimiter, Http } from "../src/http.js";
import { checkPlaywrightVersion, createBrowserProvider, LOGIN_MARKER, PLAYWRIGHT_VERSION } from "../src/jira-browser.js";
import { fakeFetch } from "./helpers/fake.js";

const DAY = 24 * 3_600_000;
const dirs: string[] = [];
let outside: string;

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "tr060-"));
  dirs.push(d);
  return d;
}

beforeEach(() => {
  outside = tmp();
  vi.stubEnv("PROOFBENCH_AUDIT_FILE", join(outside, "audit.log"));
  vi.stubEnv("PROOFBENCH_STOP_FILE", join(outside, "STOP"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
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

describe("Playwright", () => {
  it("is only used at the version the documentation installs", () => {
    expect(() => checkPlaywrightVersion(PLAYWRIGHT_VERSION)).not.toThrow();
    expect(() => checkPlaywrightVersion("1.40.0")).toThrow(new RegExp(PLAYWRIGHT_VERSION.split(".").join("\\.")));
  });
});

describe("stop switch and audit log", () => {
  const client = () => {
    const f = fakeFetch([["https://", { body: { a: 1 } }]]);
    return { http: new Http({ fetchFn: f.fetchFn, limiter: createLimiter(0), service: "Jira", secrets: [] }), calls: f.calls };
  };

  it("sends nothing while the stop file exists", async () => {
    writeFileSync(join(outside, "STOP"), "");
    const { http, calls } = client();
    const r = await http.get("https://jira.corp.example/rest/api/2/issue/PROJ-1", {});
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toMatch(/stopped/i);
    expect(calls).toHaveLength(0);
  });

  it("logs each request without its query", async () => {
    const { http } = client();
    await http.get("https://jira.corp.example/rest/api/2/issue/PROJ-1?token=abc", { Authorization: "Bearer x" });
    const [entry] = readFileSync(join(outside, "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { server: string; action: string; detail: { request: string } });
    expect(entry).toMatchObject({ server: "ticket-reader", action: "http", detail: { request: "GET https://jira.corp.example/rest/api/2/issue/PROJ-1" } });
  });
});
