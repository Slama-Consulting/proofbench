import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserProvider, LOGIN_MARKER } from "../src/jira-browser.js";

const DAY = 24 * 3_600_000;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A profile with a session whose marker says `content`; the file itself is fresh, as after a `touch`. */
function profile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "rt-marker-"));
  dirs.push(dir);
  mkdirSync(join(dir, "Default", "Network"), { recursive: true });
  writeFileSync(join(dir, "Default", "Network", "Cookies"), "");
  writeFileSync(join(dir, LOGIN_MARKER), content);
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

describe("the login time is the one written at login, not the file's date", () => {
  it("throws away a login written two days ago even if the file was touched since", async () => {
    expect(await launches(profile(new Date(Date.now() - 2 * DAY).toISOString()))).toEqual([false]);
  });

  it("treats a marker that holds no date as expired", async () => {
    expect(await launches(profile("not a date"))).toEqual([false]);
  });

  it("keeps a login written an hour ago", async () => {
    expect(await launches(profile(new Date(Date.now() - 3_600_000).toISOString()))).toEqual([true]);
  });
});
