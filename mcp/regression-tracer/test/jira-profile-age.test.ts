import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserProvider, LOGIN_MARKER, sessionMaxAgeMs } from "../src/jira-browser.js";

const BASE = "https://jira.corp.example";
const DAY = 24 * 3_600_000;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function profile(loginAgeMs: number | null): string {
  const dir = mkdtempSync(join(tmpdir(), "rt-age-"));
  dirs.push(dir);
  mkdirSync(join(dir, "Default", "Network"), { recursive: true });
  writeFileSync(join(dir, "Default", "Network", "Cookies"), "");
  if (loginAgeMs !== null) {
    // As the server writes it at login: the date is the content.
    writeFileSync(join(dir, LOGIN_MARKER), new Date(Date.now() - loginAgeMs).toISOString());
  }
  return dir;
}

function provider(dir: string, launches: boolean[]) {
  const chromium = {
    launchPersistentContext: async (_dir: string, o: { headless: boolean }) => {
      launches.push(o.headless);
      return {
        request: { get: async () => ({ ok: () => true, json: async () => ({ displayName: "the user" }) }) },
        newPage: async () => ({ goto: async () => undefined }),
        cookies: async () => [],
        close: async () => undefined,
      };
    },
  };
  return createBrowserProvider({ profileDir: dir, importPlaywright: async () => ({ chromium }) as never, maxAgeMs: DAY, sleep: async () => undefined });
}

const ask = { baseUrl: BASE, loginTimeoutMs: 10_000, allowWindow: true };

describe("Jira browser profile age", () => {
  it("deletes a profile whose last login is older than the maximum age, and asks for a new login", async () => {
    const dir = profile(2 * DAY);
    const launches: boolean[] = [];
    await provider(dir, launches)(ask);
    expect(launches).toEqual([false]);
  });

  it("keeps a profile whose last login is recent", async () => {
    const dir = profile(3_600_000);
    const launches: boolean[] = [];
    await provider(dir, launches)(ask);
    expect(launches).toEqual([true]);
  });

  it("records the login time after a login in the window", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-age-"));
    dirs.push(dir);
    const launches: boolean[] = [];
    const r = await provider(dir, launches)(ask);
    expect(r.ok).toBe(true);
    expect(existsSync(join(dir, LOGIN_MARKER))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("tightens an existing profile folder to its owner", async () => {
    const dir = profile(3_600_000);
    chmodSync(dir, 0o755);
    await provider(dir, [])(ask);
    expect(statSync(dir).mode & 0o077).toBe(0);
  });

  it("reads the maximum age in hours, 24 by default, within bounds", () => {
    expect(sessionMaxAgeMs({})).toBe(DAY);
    expect(sessionMaxAgeMs({ JIRA_SESSION_MAX_HOURS: "8" })).toBe(8 * 3_600_000);
    expect(sessionMaxAgeMs({ JIRA_SESSION_MAX_HOURS: "0" })).toBe(DAY);
    expect(sessionMaxAgeMs({ JIRA_SESSION_MAX_HOURS: "100000" })).toBe(30 * DAY);
  });
});
