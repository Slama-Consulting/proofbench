import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

const MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const IS_WIN = process.platform === "win32";
const NULL_DEVICE = IS_WIN ? "NUL" : "/dev/null";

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
 * Looks up an executable only in the absolute directories of PATH (never the cwd, never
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

function buildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    const key = k.toUpperCase();
    if (STRIPPED_ENV.has(key) || key === "GIT_OPTIONAL_LOCKS" || key === "LC_ALL" || key === "GIT_TERMINAL_PROMPT") continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.LC_ALL = "C";
  return env;
}

/**
 * Runs git without a shell (execFile) with an absolute path resolved outside the cwd. Never throws:
 * the exit code is returned; git not found, a launch failure or a timeout give
 * code -1 with the reason in stderr.
 *
 * Note for callers: the repository config must not execute code. Neutralised here:
 * core.fsmonitor, core.hooksPath, diff.external, and the filter drivers on the subcommands that write or compare files (empty: a `git diff` without --no-ext-diff fails instead of
 * running the repository's command). textconv is NOT neutralised globally: any diff/show/log -p style command must receive --no-ext-diff and --no-textconv.
 */
/** Subcommands that write or compare working-tree files: the repository's filter drivers would run there. */
const CHECKOUT_COMMANDS = new Set([
  "worktree", "checkout", "switch", "reset", "restore", "bisect", "clean", "stash", "read-tree", "merge", "cherry-pick", "revert", "rebase", "pull",
  "status", "diff", "diff-index", "diff-files", "add", "commit", "update-index", "checkout-index", "cat-file",
]);
const FILTER_NAME_RE = /^[A-Za-z0-9._-]+$/;
/** The Git LFS filter, configured the way `git lfs install` does: kept, a build may need the real files. */
const LFS_COMMAND_RE = /^git-lfs (smudge|clean|filter-process)( -- %f)?$/;

/**
 * Every filter driver configured for `cwd` (smudge, clean, process), emptied through the environment, where
 * key and value stay separate. Git LFS keeps its own commands. A name outside the safe alphabet is refused.
 */
export async function noFilters(cwd: string): Promise<NodeJS.ProcessEnv> {
  const r = await git(cwd, ["config", "-z", "--get-regexp", "^filter\\."]);
  const keys: [string, string][] = [];
  for (const entry of r.stdout.split("\0").filter(Boolean)) {
    const nl = entry.indexOf("\n");
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? "" : entry.slice(nl + 1);
    const parts = key.split(".");
    const name = parts.slice(1, -1).join(".");
    const field = parts.at(-1)!.toLowerCase();
    if (!FILTER_NAME_RE.test(name)) throw new Error(`Git filter with a refused name: ${JSON.stringify(name)}`);
    if (name === "lfs" && LFS_COMMAND_RE.test(value.trim())) continue;
    if (field === "smudge" || field === "clean" || field === "process") keys.push([`filter.${name}.${field}`, ""]);
    if (field === "required") keys.push([`filter.${name}.required`, "false"]);
  }
  const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(keys.length) };
  keys.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

const commonDirs = new Map<string, string | null>();
const filterCache = new Map<string, { stamp: string; env: NodeJS.ProcessEnv }>();

const MAX_INCLUDE_DEPTH = 5;

/** `path = …` values of a config file: its include and includeIf targets (over-reading only costs a hash). */
function includedPaths(file: string, text: string, home: string): string[] {
  return [...text.matchAll(/^\s*path\s*=\s*"?([^"\n]+?)"?\s*$/gim)].map(([, raw]) => {
    const p = raw!.trim();
    if (p.startsWith("~/")) return join(home, p.slice(2));
    return isAbsolute(p) ? p : resolve(dirname(file), p);
  });
}

/**
 * The content of every config file that can define a filter, the files they include, recursively: a change, even
 * one that keeps size and date, or one in an included file, is seen.
 */
function configStamp(commonDir: string): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const xdg = process.env.XDG_CONFIG_HOME ?? (home ? join(home, ".config") : "");
  const roots = [join(commonDir, "config"), join(commonDir, "config.worktree"), home && join(home, ".gitconfig"), xdg && join(xdg, "git", "config"), process.env.GIT_CONFIG_GLOBAL ?? ""].filter(Boolean);
  const hash = createHash("sha256");
  const seen = new Set<string>();
  const visit = (file: string, depth: number) => {
    if (seen.has(file) || depth > MAX_INCLUDE_DEPTH) return;
    seen.add(file);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      hash.update(`${file}\0-\0`);
      return;
    }
    hash.update(`${file}\0${text}\0`);
    for (const included of includedPaths(file, text, home)) visit(included, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  return hash.digest("hex");
}

/** `noFilters`, read again only when a config file changed. */
async function cachedNoFilters(cwd: string): Promise<NodeJS.ProcessEnv> {
  let common = commonDirs.get(cwd);
  if (common === undefined) {
    const r = await git(cwd, ["rev-parse", "--git-common-dir"]);
    common = r.code === 0 ? resolve(cwd, r.stdout.trim()) : null;
    if (common) commonDirs.set(cwd, common);
  }
  if (!common) return noFilters(cwd);
  const stamp = configStamp(common);
  const hit = filterCache.get(common);
  if (hit && hit.stamp === stamp) return hit.env;
  const env = await noFilters(cwd);
  filterCache.set(common, { stamp, env });
  return env;
}

export async function git(
  cwd: string,
  args: string[],
  opts: { timeoutMs?: number; input?: string } = {},
): Promise<GitResult> {
  let filters: NodeJS.ProcessEnv = {};
  if (CHECKOUT_COMMANDS.has(args[0] ?? "")) {
    try {
      filters = await cachedNoFilters(cwd);
    } catch (e) {
      return { stdout: "", stderr: (e as Error).message, code: -1 };
    }
  }
  const exe = gitPath();
  if (!exe) {
    return Promise.resolve({ stdout: "", stderr: "git not found in PATH (or invalid GIT_PATH)", code: -1 });
  }
  if (sameDir(dirname(exe), cwd)) {
    return Promise.resolve({ stdout: "", stderr: "git resolved inside the analysed repository: refused", code: -1 });
  }
  return new Promise<GitResult>((resolvePromise) => {
    const child = execFile(
      exe,
      [
        "-c", "core.quotePath=false",
        "-c", "core.fsmonitor=false",
        "-c", "diff.external=",
        "-c", `core.hooksPath=${NULL_DEVICE}`,
        ...args,
      ],
      {
        cwd,
        maxBuffer: MAX_BUFFER,
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        env: { ...buildEnv(), ...filters },
        encoding: "utf8",
        windowsHide: true,
      },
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
