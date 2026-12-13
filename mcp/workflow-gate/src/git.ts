import { execFile, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isSecretEnv } from "./secrets.js";
import { prepareCall, readGitControl, restoreGitControl, shieldArgs, shieldEnv, withConfig, type GitControl, type RawGit } from "./shield.js";

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const IS_WIN = process.platform === "win32";

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function sameDir(a: string, b: string): boolean {
  const x = resolve(a);
  const y = resolve(b);
  return IS_WIN ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Looks for an executable in the absolute PATH folders only (never the cwd, never
 * empty or relative entries). `override` (absolute) takes priority. `base` has no extension.
 */
export function findOnPath(base: string, override?: string): string | null {
  if (override && isAbsolute(override) && isFile(override)) return override;
  const name = IS_WIN ? `${base}.exe` : base;
  const pathVar = process.env.PATH ?? process.env.Path ?? "";
  const here = process.cwd();
  for (const entry of pathVar.split(delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !isAbsolute(dir) || sameDir(dir, here)) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate) && isFile(candidate)) return candidate;
  }
  return null;
}

function findGit(): string | null {
  return findOnPath("git", process.env.GIT_PATH);
}

let resolved: string | null | undefined;
function gitPath(): string | null {
  if (resolved === undefined) resolved = findGit();
  return resolved;
}

const STRIPPED_ENV = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]);
const GIT_CONFIG_RE = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/;

/**
 * git's environment: no variable named like a secret, so that a program git might still start gets none of them.
 * GIT_CONFIG_* is git's own configuration channel, set by the user: kept whole.
 */
export function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    const key = k.toUpperCase();
    if (STRIPPED_ENV.has(key) || key === "GIT_OPTIONAL_LOCKS" || key === "LC_ALL" || key === "GIT_TERMINAL_PROMPT" || (isSecretEnv(k, v) && !GIT_CONFIG_RE.test(key))) continue;
    env[k] = v;
  }
  // git finds filter and transport programs (git-lfs, ssh…) through PATH: only absolute folders, never the
  // repository or the current folder.
  for (const key of Object.keys(env).filter((k) => k.toUpperCase() === "PATH")) {
    env[key] = (env[key] ?? "").split(delimiter).filter((d) => d.trim() !== "" && isAbsolute(d.trim().replace(/^"(.*)"$/, "$1"))).join(delimiter);
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.LC_ALL = "C";
  return env;
}

function failed(stderr: string): GitResult {
  return { stdout: "", stderr, code: -1 };
}

/** The executable, or why it cannot be used. */
function gitFor(cwd: string): string | GitResult {
  const exe = gitPath();
  if (!exe) return failed("git not found in PATH (or GIT_PATH invalid)");
  if (sameDir(dirname(exe), cwd)) return failed("git resolved inside the analysed repo: refused");
  return exe;
}

function execGit(exe: string, cwd: string, argv: string[], env: NodeJS.ProcessEnv, opts: { timeoutMs?: number; input?: string }): Promise<GitResult> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      exe,
      argv,
      { cwd, maxBuffer: MAX_BUFFER, timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, env, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr, code: 0 });
        } else if (typeof error.code === "number") {
          resolvePromise({ stdout, stderr, code: error.code });
        } else {
          resolvePromise({ stdout, stderr: `${stderr}${error.message}`, code: -1 });
        }
      },
    );
    if (opts.input !== undefined) {
      // A git that exits early closes stdin: the write error must not kill the server.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(opts.input);
    }
  });
}

/** The shield's own reads (config, rev-parse): shielded arguments and environment, no inspection. */
const raw: RawGit = (cwd, args, env = {}) => {
  const exe = gitFor(cwd);
  return typeof exe === "string" ? execGit(exe, cwd, shieldArgs(args), { ...gitEnv(), ...shieldEnv(), ...env }, {}) : Promise.resolve(exe);
};

/** Arguments and environment for one shielded call: see `prepareCall` in shield.ts. */
async function prepare(cwd: string, args: string[]): Promise<{ argv: string[]; env: NodeJS.ProcessEnv }> {
  const { argv, overrides, env } = await prepareCall(cwd, args, raw);
  return { argv, env: withConfig({ ...gitEnv(), ...shieldEnv(), ...env }, overrides) };
}

/**
 * Runs git through the shield (shield.ts), without a shell (execFile), using an absolute path resolved outside the
 * cwd. Never throws: the exit code is returned; git not found, a refused subcommand, a launch failure or a timeout
 * give code -1 with the reason in stderr.
 */
export async function git(
  cwd: string,
  args: string[],
  opts: { timeoutMs?: number; input?: string } = {},
): Promise<GitResult> {
  const exe = gitFor(cwd);
  if (typeof exe !== "string") return exe;
  let call: { argv: string[]; env: NodeJS.ProcessEnv };
  try {
    call = await prepare(cwd, args);
  } catch (e) {
    return failed((e as Error).message);
  }
  return execGit(exe, cwd, call.argv, call.env, opts);
}

/** Git control files of the repository, to put back after the tested code ran: see shield.ts. */
export const readControl = (cwd: string) => readGitControl(cwd, raw);
export const restoreControl = (control: GitControl) => restoreGitControl(control, raw);

/**
 * Like `git`, line by line: `git log -p` on a real repo overflows any buffer. Code -1 if the timeout is exceeded,
 * so that an incomplete walk never passes for a walk with no result.
 */
export async function gitLines(cwd: string, args: string[], onLine: (line: string) => void, timeoutMs: number): Promise<GitResult> {
  const exe = gitFor(cwd);
  if (typeof exe !== "string") return exe;
  let call: { argv: string[]; env: NodeJS.ProcessEnv };
  try {
    call = await prepare(cwd, args);
  } catch (e) {
    return failed((e as Error).message);
  }
  return new Promise((done) => {
    const child = spawn(exe, call.argv, { cwd, env: call.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr = (stderr + d).slice(-4000);
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", onLine);
    const closed = new Promise((r) => lines.once("close", r));
    child.on("error", (e) => done({ stdout: "", stderr: e.message, code: -1 }));
    child.on("close", (code, signal) => {
      void closed.then(() => done({ stdout: "", stderr, code: signal || code === null ? -1 : code }));
    });
  });
}
