import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { findOnPath } from "./git.js";
import { runProgram, type RunResult } from "./run.js";
import type { Sandbox } from "./sandbox.js";
import { isSecretEnv, redact } from "./secrets.js";

export type { RunResult };

export const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_CAP = 20_000;
const STRIPPED_ENV = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]);
const SHELL_META_RE = /[&|<>^%!"\r\n]/;
const BATCH_RE = /\.(bat|cmd)[\s.]*$/i;
const STRICT_BATCH_RE = /\.(bat|cmd)$/i;


export interface ResolvedCommand {
  file: string;
  args: string[];
  verbatim: boolean;
}

/** The code under test receives neither the server's credentials nor its caller's git settings. */
export function commandEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => !STRIPPED_ENV.has(k.toUpperCase()) && !isSecretEnv(k, v)),
  );
}

function refuse(why: string): never {
  throw new Error(`Command refused: ${why}`);
}

/**
 * A .bat or .cmd cannot run without cmd.exe, whose parsing would make the command differ from the array shown. Only
 * a file inside the repo qualifies, and no argument may carry a metacharacter. The returned path is relative: the
 * repo's own path never enters the cmd.exe line.
 */
function resolveBatch(command: string[], root: string): ResolvedCommand {
  const [script] = command as [string];
  if (!STRICT_BATCH_RE.test(script)) refuse(`ambiguous extension: ${JSON.stringify(script)}`);
  for (const arg of command) {
    if (SHELL_META_RE.test(arg)) refuse(`metacharacter in ${JSON.stringify(arg)}`);
  }
  const real = realpathSync(root);
  const full = resolve(root, script);
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st?.isFile() || st.isSymbolicLink()) refuse(`${JSON.stringify(script)} is not a file in the repo`);
  const rel = relative(real, realpathSync(full));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) refuse(`${JSON.stringify(script)} is outside the repo`);
  if (SHELL_META_RE.test(rel)) refuse(`metacharacter in ${JSON.stringify(rel)}`);
  const line = [`.\\${rel.split("/").join("\\")}`, ...command.slice(1)].map((a) => `"${a}"`).join(" ");
  const cmd = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
  return { file: cmd, args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

export function resolveCommand(command: string[], root: string, platform: string = process.platform): ResolvedCommand {
  const [file, ...args] = command;
  if (!file) refuse("empty command");
  // Any program the user approved runs, a shell included: refusing names never stopped the tested code, which can do
  // anything itself. What runs is exactly the array shown in the gate_start approval prompt.
  if (platform === "win32" && BATCH_RE.test(file)) return resolveBatch(command, root);
  return { file, args, verbatim: false };
}

export const baseName = (file: string) => file.split(/[\\/]/).at(-1)?.toLowerCase().replace(/[\s.]+$/, "").replace(/\.exe$/, "") ?? "";

function isInsideLexically(path: string, root: string): boolean {
  const rel = relative(root, resolve(root, path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function insideRepo(path: string, root: string): boolean {
  const full = resolve(root, path);
  if (!existsSync(full)) return false;
  const rel = relative(realpathSync(root), realpathSync(full));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Two forms only: `node --test [repo-relative paths]`, or `node <repo script> [arguments]`.
 * No other option exists. This filter stops a mistake, not a hostile command: the script does what it wants.
 */
function checkNode(command: string[], root: string, allowMissing: boolean): void {
  const present = (path: string) => insideRepo(path, root) || (allowMissing && !existsSync(resolve(root, path)) && isInsideLexically(path, root));
  const [first, ...rest] = command.slice(1);
  if (first === undefined) refuse("node without a repo script");
  if (first === "--test") {
    for (const path of rest) {
      if (path.startsWith("-") || isAbsolute(path) || !present(path)) refuse(`test path: ${JSON.stringify(path)}`);
    }
    return;
  }
  const notFile = existsSync(resolve(root, first)) && !lstatSync(resolve(root, first)).isFile();
  if (first.startsWith("-") || !present(first) || notFile) refuse(`node requires a repo script first: ${JSON.stringify(first)}`);
}

/** Two spellings of the same command have the same key. */
export function commandKey(command: string[], root: string): string {
  const normal = command.slice(1).map((arg) => {
    const full = resolve(root, arg);
    return !arg.startsWith("-") && existsSync(full) ? relative(realpathSync(root), realpathSync(full)) : arg;
  });
  return JSON.stringify([baseName(command[0] as string), ...normal]);
}

/** A name that does not resolve would fail at every step, and a launch failure is not a failing test. */
function checkResolvable(file: string, root: string): void {
  const found = /[\\/]/.test(file) ? existsSync(resolve(root, file)) : findOnPath(file.replace(/\.exe$/i, "")) !== null;
  if (found) return;
  throw new Error(`Command not found: ${JSON.stringify(file)}. On Windows, npm, npx and gradle are .cmd files outside the repo: call node with the tool's path, or gradlew.bat.`);
}

/** Up-front check. Commands are arrays; the first element is the executable. */
export function checkCommand(command: string[], root: string, allowMissing = false): void {
  const { file } = resolveCommand(command, root);
  if (baseName(command[0] as string) === "node") checkNode(command, root, allowMissing);
  if (file === command[0]) checkResolvable(file, root);
}

/** No shell. Never throws for a command failure; a refused .bat throws. See run.ts. */
export function runCommand(command: string[], cwd: string, limitMs: number, sandbox?: Sandbox): Promise<RunResult> {
  const { file, args, verbatim } = resolveCommand(command, cwd);
  return runProgram(file, args, { cwd, env: commandEnv(), limitMs, verbatim, sandbox });
}

/** Redact before cutting: a secret straddling the limit must not leak half of itself. The tail carries the failure. */
export function storedOutput(text: string, cap: number = OUTPUT_CAP): string {
  const clean = redact(text);
  return clean.length > cap ? `[truncated]\n${clean.slice(-cap)}` : clean;
}
