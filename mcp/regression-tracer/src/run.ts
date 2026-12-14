// Runs the tested code. The same file lives in workflow-gate and regression-tracer: scripts/consistency.test.mjs
// fails if the two copies differ.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { sandboxed, STARTED, STARTED_FD, type Sandbox } from "./sandbox.js";

export interface RunResult {
  /** `null`: no usable code (launch failure, signal, timeout, output too long). */
  exitCode: number | null;
  failure?: string;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

const IS_WIN = process.platform === "win32";
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** After the kill, time allowed for the output to close before giving up and returning anyway. */
const KILL_GRACE_MS = 3_000;

/**
 * Kills the program and everything it started. Outside Windows it leads its own process group (`spawn` with
 * `detached`; `execFile` ignores that option), and the whole group goes. A process that left the group (setsid, a
 * daemon, a shell's job control) is out of reach.
 */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (IS_WIN) {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    execFile(taskkill, ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // the group is already empty
  }
}

/**
 * No shell. Never throws. Outside Windows, when the program exits, what it left running in its group is stopped
 * too, so that nothing goes on writing after the result; on Windows only a timeout stops its tree. On Windows, killing a process gives exit code 1: a timeout must
 * not pass for a failing test, hence `timedOut`.
 */
export function runProgram(file: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; limitMs: number; verbatim?: boolean; sandbox?: Sandbox | undefined }): Promise<RunResult> {
  return new Promise((done) => {
    if (opts.sandbox) {
      try {
        ({ file, args } = sandboxed(file, args, opts.cwd, opts.sandbox));
      } catch (e) {
        done({ exitCode: null, failure: (e as Error).message, timedOut: false, stdout: "", stderr: "" });
        return;
      }
    }
    let timedOut = false;
    let settled = false;
    let failure: string | undefined;
    let started = "";
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const timers: NodeJS.Timeout[] = [];
    let child: ChildProcess;
    const settle = (result: RunResult) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      // Outside Windows the group outlives its leader and is stopped here. On Windows, taskkill needs the leader:
      // once it has exited, its children are out of reach, and its pid may already be someone else's.
      if (!IS_WIN) killTree(child);
      done(result);
    };
    const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");
    try {
      child = spawn(file, [...args], {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: true,
        windowsVerbatimArguments: opts.verbatim === true,
        detached: !IS_WIN,
        stdio: opts.sandbox ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      done({ exitCode: null, failure: (e as Error).message, timedOut, stdout: "", stderr: "" });
      return;
    }
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        failure ??= "output too long";
        killTree(child);
        return;
      }
      into.push(chunk);
    };
    child.stdout?.on("data", collect(out));
    child.stderr?.on("data", collect(err));
    child.stdio[STARTED_FD]?.on("data", (chunk: Buffer) => {
      if (started.length < STARTED.length) started += chunk.toString("utf8");
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end();
    child.on("error", (e) => settle({ exitCode: null, failure: e.message, timedOut, stdout: text(out), stderr: text(err) }));
    // Its group goes as soon as it exits: a grandchild holding the output open would otherwise delay the result.
    child.on("exit", () => {
      if (!IS_WIN) killTree(child);
    });
    child.on("close", (code, signal) => {
      const stdout = text(out);
      const stderr = text(err);
      if (timedOut) settle({ exitCode: null, failure: "timed out", timedOut, stdout, stderr });
      else if (failure) settle({ exitCode: null, failure, timedOut, stdout, stderr });
      else if (opts.sandbox && started !== STARTED) {
        const why = stderr.trim().split("\n")[0] || `exit code ${String(code ?? signal)}`;
        settle({ exitCode: null, failure: `the sandbox did not start the command (${why})`, timedOut, stdout, stderr });
      }
      else if (signal || code === null) settle({ exitCode: null, failure: `signal ${signal ?? "unknown"}`, timedOut, stdout, stderr });
      else settle({ exitCode: code, timedOut, stdout, stderr });
    });
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killTree(child);
        timers.push(setTimeout(() => settle({ exitCode: null, failure: "forced stop", timedOut, stdout: "", stderr: "" }), KILL_GRACE_MS));
      }, opts.limitMs),
    );
  });
}
