// The optional sandbox for the tested code. The same file lives in workflow-gate and regression-tracer:
// scripts/consistency.test.mjs fails if the two copies differ.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

/** What the user approved: network or not, and folders outside the working directory the code may write. */
export interface SandboxOptions {
  network?: boolean | undefined;
  writable?: string[] | undefined;
}

export interface Sandbox {
  network: boolean;
  /** Real paths, checked. */
  writable: string[];
}

/** bubblewrap is looked for only here, never in PATH: a program planted earlier in PATH would be the sandbox. */
export const BWRAP_PATHS: readonly string[] = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];

/**
 * bubblewrap exits 1 when it cannot set the sandbox up, like a failing test. So the command is started by a shell
 * that first writes this word on this descriptor: without it, the command never ran, and its exit code means nothing.
 */
export const STARTED_FD = 3;
export const STARTED = "started";

/**
 * Credentials hidden even though the rest of the home folder stays readable. Reading the rest is not the threat
 * the sandbox removes: with the network off nothing read can leave, and nothing outside the working directory
 * can be written. With the network on, these at least stay out of reach.
 */
const HIDDEN = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config/gcloud", ".config/gh", ".config/glab-cli", ".proofbench",
  ".claude", ".netrc", ".git-credentials", ".npmrc", ".pypirc", ".gradle/gradle.properties", ".m2/settings.xml", ".android/adbkey",
];

/**
 * What a gate or a bisect asks for: options, `false` to run without a sandbox on purpose, or nothing for the default.
 */
export type SandboxChoice = SandboxOptions | false;

/** The sandbox the commands get, or why they run without one. */
export interface SandboxDecision {
  sandbox?: Sandbox;
  /** Why the commands run with the user's rights, when they do. */
  off?: string;
  /** Off only because this machine cannot start a sandbox, not by choice: shown in the result and the report. */
  unavailable?: boolean;
}

/**
 * On by default whenever bubblewrap can start here: network off, only the working directory writable.
 * `false` (or `PROOFBENCH_SANDBOX=0`) turns it off on purpose. Options (or `PROOFBENCH_SANDBOX=1`) make it
 * required: refused up front when it cannot start. Without options, a machine that cannot start one runs the
 * commands unsandboxed, and says so.
 */
export function decideSandbox(asked: SandboxChoice | undefined, candidates: readonly string[] = BWRAP_PATHS): SandboxDecision {
  if (asked === false) return { off: "turned off on purpose (sandbox: false)" };
  if (asked !== undefined || process.env.PROOFBENCH_SANDBOX === "1") {
    const sandbox = sandboxFor(asked || {})!;
    assertSandboxAvailable(candidates);
    return { sandbox };
  }
  if (process.env.PROOFBENCH_SANDBOX === "0") return { off: "turned off on purpose (PROOFBENCH_SANDBOX=0)" };
  const why = unavailable(candidates);
  if (why) {
    return {
      off: `NO SANDBOX: ${why}. The commands run with your rights, your files and the network. Install bubblewrap, or pass sandbox: false to run without it on purpose.`,
      unavailable: true,
    };
  }
  return { sandbox: { network: false, writable: [] } };
}

/** On with `PROOFBENCH_SANDBOX=1` for every run, or for one gate or bisect when its `sandbox` option is given. */
export function sandboxFor(asked: SandboxOptions | undefined): Sandbox | undefined {
  if (process.env.PROOFBENCH_SANDBOX !== "1" && asked === undefined) return undefined;
  return { network: asked?.network === true, writable: (asked?.writable ?? []).map(checkWritable) };
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/** A folder the code may write besides its working directory: never the home folder, its parents or a credential. */
export function checkWritable(path: string): string {
  if (!isAbsolute(path)) throw new Error(`Sandbox: writable path must be absolute: ${path}`);
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new Error(`Sandbox: writable path is not a folder: ${path}`);
  const real = realpathSync(path);
  const home = realpathSync(homedir());
  if (inside(home, real)) throw new Error(`Sandbox: the home folder or one of its parents cannot be writable: ${path}`);
  for (const name of HIDDEN) {
    const hidden = join(home, name);
    if (inside(real, hidden) || inside(hidden, real)) throw new Error(`Sandbox: ${path} holds or is inside ${hidden}, which stays hidden`);
  }
  return real;
}

/** The bubblewrap program, if one is installed in a system folder, owned by root and writable by root only. */
export function findBwrap(candidates: readonly string[] = BWRAP_PATHS): string | null {
  for (const path of candidates) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st?.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) continue;
    return path;
  }
  return null;
}

const BASE = ["--die-with-parent", "--new-session", "--unshare-all", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];

/** Why each bubblewrap tried cannot start a sandbox here, or "" when it can: tried once per path. */
const probed = new Map<string, string>();

function probe(bwrap: string): string {
  let why = probed.get(bwrap);
  if (why === undefined) {
    const r = spawnSync(bwrap, [...BASE, "--", "true"], { encoding: "utf8", timeout: 10_000 });
    why = r.status === 0 ? "" : (r.stderr?.trim().split("\n")[0] || r.error?.message || `exit code ${String(r.status)}`);
    probed.set(bwrap, why);
  }
  return why;
}

/** Refuses up front, before anything runs, when a sandbox is asked for and cannot be had. */
export function assertSandboxAvailable(candidates: readonly string[] = BWRAP_PATHS): string {
  const why = unavailable(candidates);
  if (why) throw new Error(`Sandbox requested, but ${why}: refused, nothing runs.`);
  return findBwrap(candidates)!;
}

/** Why no sandbox can start on this machine, or "" when one can. */
function unavailable(candidates: readonly string[]): string {
  if (process.platform !== "linux") return `the sandbox exists only on Linux (here: ${process.platform})`;
  const bwrap = findBwrap(candidates);
  if (!bwrap) return `bubblewrap is not installed (${candidates.join(", ")}). Install the bubblewrap package`;
  const why = probe(bwrap);
  if (why) {
    return `${bwrap} cannot start a sandbox here (${why}). On Ubuntu 24.04 and later, AppArmor forbids user namespaces to programs without a profile: give bwrap a profile that allows them (the README shows it)`;
  }
  return "";
}

/**
 * The program and arguments that run `file args` inside bubblewrap: the whole system read-only, the credentials of
 * HIDDEN replaced by empty ones, a private /tmp, no network unless asked, and only `cwd` and the approved folders
 * writable. Its own process and pid namespace: when the program exits or is killed, everything it started goes,
 * a daemon or a `setsid` included.
 */
export function sandboxed(file: string, args: readonly string[], cwd: string, sandbox: Sandbox, candidates?: readonly string[]): { file: string; args: string[] } {
  const bwrap = assertSandboxAvailable(candidates);
  const home = realpathSync(homedir());
  const work = realpathSync(cwd);
  const argv = [...BASE, ...(sandbox.network ? ["--share-net"] : [])];
  const runtime = typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : "";
  if (runtime && existsSync(runtime)) argv.push("--tmpfs", runtime);
  for (const name of HIDDEN) {
    const path = join(home, name);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) argv.push("--tmpfs", path);
    else argv.push("--ro-bind", "/dev/null", path);
  }
  for (const dir of [work, ...sandbox.writable]) argv.push("--bind", dir, dir);
  argv.push("--chdir", work, "--", "/bin/sh", "-c", `printf ${STARTED} >&${STARTED_FD} && exec ${STARTED_FD}>&- "$@"`, "sh");
  // Inside, a relative path would be looked up in PATH: it is made absolute.
  argv.push(/[\\/]/.test(file) ? resolve(work, file) : file, ...args);
  return { file: bwrap, args: argv };
}
