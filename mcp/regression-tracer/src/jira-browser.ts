import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { guard } from "./guard.js";
import { namesUser, type BrowserCookie, type SessionOutcome, type SessionProvider } from "./jira-session.js";

const POLL_MS = 2000;
const PROBE_TIMEOUT_MS = 10_000;
const INSTALL_MISS =
  "Jira: browser unavailable, links not verified. Install with `npm install playwright@1.64.1` then `npx playwright install chromium`";
const LAUNCH_MISS = "Jira: the browser did not start (profile already open?), links not verified";
const NO_WINDOW_MISS = "Jira: session missing or expired, links not verified";

/** The only Playwright surface used: nothing to read a page or fill in a field. */
interface ProbeResponse {
  ok(): boolean;
  json(): Promise<unknown>;
}
interface Context {
  request: { get(url: string, init: { headers: Record<string, string>; timeout: number; maxRedirects: number }): Promise<ProbeResponse> };
  newPage(): Promise<{ goto(url: string, init: { waitUntil: "domcontentloaded" }): Promise<unknown> }>;
  cookies(url?: string): Promise<BrowserCookie[]>;
  close(): Promise<void>;
}
export interface PlaywrightModule {
  chromium: { launchPersistentContext(dir: string, init: { headless: boolean }): Promise<Context> };
}

export interface BrowserOptions {
  profileDir?: string;
  /** How long a saved login is reused; by default `sessionMaxAgeMs(process.env)`. */
  maxAgeMs?: number;
  importPlaywright?: () => Promise<PlaywrightModule>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function defaultProfileDir(): string {
  return join(homedir(), ".proofbench", "chrome-profile");
}

/** Recent path first, then older ones: Chromium moved its cookies file. */
const COOKIE_FILES = [["Default", "Network", "Cookies"], ["Default", "Cookies"], ["Cookies"]];

export function profileHasSession(dir: string): boolean {
  return COOKIE_FILES.some((parts) => existsSync(join(dir, ...parts)));
}

/** Written in the profile after a login in the window: its date is the date of that login. */
export const LOGIN_MARKER = ".proofbench-login";
const HOUR_MS = 3_600_000;
const DEFAULT_MAX_AGE_HOURS = 24;
const MAX_MAX_AGE_HOURS = 30 * 24;

/** JIRA_SESSION_MAX_HOURS: how long a saved login is reused, 24 h by default, 30 days at most. */
export function sessionMaxAgeMs(env: Record<string, string | undefined>): number {
  const n = Number(env["JIRA_SESSION_MAX_HOURS"]);
  return (Number.isFinite(n) && n > 0 ? Math.min(n, MAX_MAX_AGE_HOURS) : DEFAULT_MAX_AGE_HOURS) * HOUR_MS;
}

/** Clock difference tolerated between the login and now. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Date of the last login: the date written in the marker at login (its file date would move with a mere touch).
 * A marker that holds no date, a date in the future, or a profile with no marker count as expired: only a login
 * this server saw starts the clock. `null`: no profile yet.
 */
function loginTime(dir: string): number | null {
  const marker = join(dir, LOGIN_MARKER);
  if (existsSync(marker)) {
    const t = Date.parse(readFileSync(marker, "utf8").trim());
    return Number.isNaN(t) || t > Date.now() + CLOCK_SKEW_MS ? 0 : t;
  }
  return COOKIE_FILES.some((parts) => existsSync(join(dir, ...parts))) ? 0 : null;
}

/**
 * The profile holds the identity provider's session, which opens more than Jira: it stays its owner's alone, and
 * a login older than the maximum age is thrown away rather than reused.
 */
function prepareProfile(dir: string, maxAgeMs: number): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  const last = loginTime(dir);
  if (last !== null && Date.now() - last > maxAgeMs) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/** The version the documentation installs: the browser that holds the identity session runs no other. */
export const PLAYWRIGHT_VERSION = "1.64.1";

export function checkPlaywrightVersion(found: string): void {
  if (found !== PLAYWRIGHT_VERSION) {
    throw new Error(`playwright ${found} found, ${PLAYWRIGHT_VERSION} expected: run \`npm install playwright@${PLAYWRIGHT_VERSION}\` then \`npx playwright install chromium\``);
  }
}

/** Specifier held in a variable: neither the build nor the server load depends on this optional package. */
async function loadPlaywright(): Promise<PlaywrightModule> {
  const name = "playwright";
  const manifest = createRequire(import.meta.url)(`${name}/package.json`) as { version?: unknown };
  checkPlaywrightVersion(String(manifest.version));
  return (await import(name)) as PlaywrightModule;
}

/** Authenticated only if Jira names someone. Goes through the API: the page where the user logs in stays untouched. */
async function isAuthenticated(context: Context, probeUrl: string): Promise<boolean> {
  try {
    const res = await context.request.get(probeUrl, {
      headers: { Accept: "application/json" },
      timeout: PROBE_TIMEOUT_MS,
      maxRedirects: 0,
    });
    return res.ok() && namesUser(await res.json());
  } catch {
    return false;
  }
}

function launchMiss(e: unknown): string {
  // The error text is not returned: it may quote local paths.
  return /Executable doesn't exist|playwright install/i.test(String((e as Error)?.message)) ? INSTALL_MISS : LAUNCH_MISS;
}

/**
 * Default provider: persistent Chromium profile. Headless if the profile has already been used, otherwise a visible
 * window where the user logs in on their own (SSO, MFA). Nothing is typed or read in the page: the server probes the API and
 * waits. Any failure becomes a miss, without the error text.
 */
export function createBrowserProvider(options: BrowserOptions = {}): SessionProvider {
  const profileDir = options.profileDir ?? defaultProfileDir();
  const importPlaywright = options.importPlaywright ?? loadPlaywright;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? sessionMaxAgeMs(process.env);

  return async ({ baseUrl, loginTimeoutMs, allowWindow }): Promise<SessionOutcome> => {
    try {
      // The browser holds the identity session: under the stop switch, and in the audit log, like any request.
      guard("regression-tracer", "jira_session", { baseUrl, allowWindow });
    } catch (e) {
      return { ok: false, miss: `Jira: ${(e as Error).message}` };
    }
    let chromium: PlaywrightModule["chromium"];
    try {
      ({ chromium } = await importPlaywright());
    } catch (e) {
      const wrongVersion = /^playwright \S+ found/.test((e as Error).message);
      return { ok: false, miss: wrongVersion ? `Jira: ${(e as Error).message}` : INSTALL_MISS };
    }
    const probeUrl = `${baseUrl}/rest/api/2/myself`;

    try {
      prepareProfile(profileDir, maxAgeMs);
      if (profileHasSession(profileDir)) {
        const context = await chromium.launchPersistentContext(profileDir, { headless: true });
        try {
          if (await isAuthenticated(context, probeUrl)) return { ok: true, cookies: await context.cookies(baseUrl) };
        } finally {
          await context.close();
        }
      }
      if (!allowWindow) return { ok: false, miss: NO_WINDOW_MISS };

      const context = await chromium.launchPersistentContext(profileDir, { headless: false });
      try {
        try {
          const page = await context.newPage();
          await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
        } catch {
          // An interrupted SSO redirect does not close the window: the user can continue.
        }
        const deadline = now() + loginTimeoutMs;
        for (;;) {
          if (await isAuthenticated(context, probeUrl)) {
            writeFileSync(join(profileDir, LOGIN_MARKER), new Date().toISOString(), { mode: 0o600 });
            return { ok: true, cookies: await context.cookies(baseUrl), windowOpened: true };
          }
          const left = deadline - now();
          if (left <= 0) break;
          await sleep(Math.min(POLL_MS, left));
        }
      } finally {
        await context.close();
      }
      const seconds = Math.round(loginTimeoutMs / 1000);
      return {
        ok: false,
        windowOpened: true,
        miss: `Jira: login not completed within ${seconds} s, links not verified. Finish logging in and retry: restarting the MCP server reopens the window`,
      };
    } catch (e) {
      return { ok: false, miss: launchMiss(e) };
    }
  };
}

export const browserSessionProvider: SessionProvider = createBrowserProvider();
