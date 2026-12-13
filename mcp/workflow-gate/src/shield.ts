// The git shield. The same file lives in workflow-gate and regression-tracer: scripts/consistency.test.mjs
// fails if the two copies differ.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";

export interface ShieldResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Runs git with the shielded arguments and environment, without the per-call checks: the shield's own reads. */
export type RawGit = (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<ShieldResult>;

export const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/**
 * Every key that makes git start a program on the paths these servers use, set on the command line, where it wins
 * over every config file. A program path that cannot run (the null device) fails instead of running anything.
 * Transports: only the built-in ones; a `name::address` remote would start `git-remote-name`.
 */
const SAFE_CONFIG = [
  "core.quotePath=false",
  // Empty, not "false": before git 2.36 the value is a program path, and "false" ran /usr/bin/false.
  "core.fsmonitor=",
  `core.hooksPath=${NULL_DEVICE}`,
  "diff.external=",
  "core.askPass=",
  "log.showSignature=false",
  `gpg.program=${NULL_DEVICE}`,
  `gpg.ssh.program=${NULL_DEVICE}`,
  `gpg.x509.program=${NULL_DEVICE}`,
  "gpg.ssh.defaultKeyCommand=",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
  "protocol.allow=never",
  "protocol.https.allow=always",
  "protocol.http.allow=always",
  "protocol.ssh.allow=always",
  "protocol.git.allow=always",
  "protocol.file.allow=always",
  "gc.auto=0",
  "maintenance.auto=false",
].flatMap((kv) => ["-c", kv]);

/**
 * Environment every shielded git gets. `GIT_ALLOW_PROTOCOL` wins over every `protocol.*.allow` key, a repository's
 * own included: only the built-in transports. No fetch behind a read (git 2.44 and later). Git LFS downloads
 * nothing unless the server was started with `PROOFBENCH_LFS_SMUDGE=1`: a tracked `.lfsconfig` picks its host.
 */
export function shieldEnv(): NodeJS.ProcessEnv {
  return {
    GIT_ALLOW_PROTOCOL: "https:http:ssh:git:file",
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_NO_LAZY_FETCH: "1",
    // `refs/replace` would make git show other content than a commit holds.
    GIT_NO_REPLACE_OBJECTS: "1",
    ...(process.env.PROOFBENCH_LFS_SMUDGE === "1" ? {} : { GIT_LFS_SKIP_SMUDGE: "1" }),
  };
}

/**
 * Options inserted after the subcommand: diff drivers named in `.gitattributes` run their command or textconv
 * unless told not to, and a submodule's own filters are never in the list the shield empties.
 */
const NO_DRIVERS = ["--no-ext-diff", "--no-textconv"];
const INSERTED: Record<string, string[]> = {
  diff: [...NO_DRIVERS, "--ignore-submodules=all"],
  "diff-index": [...NO_DRIVERS, "--ignore-submodules=all"],
  "diff-files": [...NO_DRIVERS, "--ignore-submodules=all"],
  "diff-tree": NO_DRIVERS,
  show: NO_DRIVERS,
  log: NO_DRIVERS,
  blame: ["--no-textconv"],
  grep: ["--no-textconv"],
  status: ["--ignore-submodules=all"],
};

/**
 * Subcommands that write, compare or read working-tree files: the filter drivers would run there. `describe
 * --dirty`, `blame` without a revision and `hash-object` on a file read the work tree through the clean filter.
 */
const WRITES_FILES = new Set(["clone", "worktree", "checkout", "switch", "reset", "restore", "bisect", "clean", "stash", "read-tree", "status", "diff", "diff-index", "diff-files", "add", "update-index", "checkout-index", "describe", "blame", "hash-object"]);

/** The only subcommands the servers run. Each was reviewed for the programs it can start; any other is refused. */
const REVIEWED = new Set([
  ...Object.keys(INSERTED),
  ...WRITES_FILES,
  "rev-parse", "rev-list", "merge-base", "for-each-ref", "symbolic-ref", "show-ref", "tag", "branch", "remote", "config",
  "ls-tree", "ls-files", "cat-file", "patch-id", "name-rev", "describe", "hash-object", "var", "fetch", "clone",
  // Used by the tests to build repositories: no program to start once hooks are off and signing cannot run.
  "update-ref", "commit", "--version",
]);

const CALLER_CONFIG_RE = /^versionsort\.(suffix|prereleaseSuffix)=[^\n]*$/i;

/** `cat-file` and `ls-files` only run a filter when asked to; asking is refused. */
const FILTER_OPTIONS_RE = /^--(filters|textconv)(=|$)/;

/**
 * The full argument list for one git call, or a refusal: the shielded config, then the subcommand with the
 * options that keep its drivers from running.
 */
export function shieldArgs(args: readonly string[]): string[] {
  // A caller may only set version sorting in front of the subcommand; the shield's own keys come after and win.
  const leading: string[] = [];
  let i = 0;
  while (args[i] === "-c") {
    const kv = args[i + 1] ?? "";
    if (!CALLER_CONFIG_RE.test(kv)) throw new Error(`git -c refused in front of the subcommand: ${JSON.stringify(kv)}`);
    leading.push("-c", kv);
    i += 2;
  }
  const [sub, ...rest] = args.slice(i);
  if (sub === undefined || !REVIEWED.has(sub)) throw new Error(`git subcommand not reviewed by the shield: ${JSON.stringify(sub ?? "")}`);
  if ((sub === "cat-file" || sub === "ls-files") && rest.some((a) => FILTER_OPTIONS_RE.test(a))) throw new Error(`git ${sub} with a filter option: refused`);
  return [...leading, ...SAFE_CONFIG, sub, ...(INSERTED[sub] ?? []), ...rest];
}

/** The subcommand, after the caller's leading `-c` pairs. */
const subcommandOf = (args: readonly string[]) => args.find((a, i) => a !== "-c" && args[i - 1] !== "-c");

export const writesFiles = (args: readonly string[]) => WRITES_FILES.has(subcommandOf(args) ?? "");
export const isFetch = (args: readonly string[]) => subcommandOf(args) === "fetch";

/** Any name git accepts: its keys go through the environment, where a name cannot become an option. */
const FILTER_NAME_RE = /^[^\n\0]+$/;
/** The Git LFS filter, configured the way `git lfs install` does: kept, a build may need the real files. */
const LFS_COMMAND_RE = /^git-lfs (smudge|clean|filter-process)( --skip)?( -- %f)?$/;
/** Git LFS keys that name a program: in the repository's own config they make LFS untrusted. */
const LFS_PROGRAM_RE = /^lfs\.(customtransfer\..+|standalonetransferagent|extension\..+)$/i;
/**
 * Keys of the repository's own config that would, during a fetch, start a program, hand it credentials, send your
 * credentials through someone else (a proxy, other certificates than the system's), or fetch from another URL than
 * the one asked (`insteadOf`).
 */
const FETCH_KEY_RE = /^(credential(\..+)?\.helper|core\.(sshcommand|gitproxy|alternaterefscommand)|remote\..+\.(uploadpack|receivepack|vcs|proxy)|http(\..+)?\.(proxy|sslcainfo|sslcapath|proxysslcainfo)|url\..+\.(insteadof|pushinsteadof))$/i;
/** TLS checks turned off by the repository's own config: anyone on the path then reads the credentials. */
const TLS_OFF_RE = /^http(\..+)?\.sslverify$/i;
/** A partial clone fetches missing objects during a read, with the repository's transport settings. */
const PARTIAL_CLONE_RE = /^(extensions\.partialclone|remote\..+\.(promisor|partialclonefilter))$/i;

interface ConfigEntry {
  scope: string;
  origin: string;
  key: string;
  value: string;
}

/** What one listing of the effective config says about a repository, for one git call. */
export interface Inspection {
  /** Config keys, as `GIT_CONFIG_KEY_n`/`VALUE_n` pairs, that empty every filter driver. */
  overrides: [string, string][];
  /** Keys of the repository's own config that may not take part in a fetch. */
  fetchBlockers: string[];
  partialClone: boolean;
}

async function listConfig(cwd: string, raw: RawGit): Promise<ConfigEntry[]> {
  const r = await raw(cwd, ["config", "-z", "--includes", "--list", "--show-origin", "--show-scope"]);
  if (r.code !== 0) throw new Error(`git config --show-scope failed (git 2.26 or later is needed): ${r.stderr.trim()}`);
  const parts = r.stdout.split("\0");
  const out: ConfigEntry[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const entry = parts[i + 2]!;
    const nl = entry.indexOf("\n");
    out.push({ scope: parts[i]!, origin: parts[i + 1]!, key: nl < 0 ? entry : entry.slice(0, nl), value: nl < 0 ? "" : entry.slice(nl + 1) });
  }
  return out;
}

/** Per file content: what it includes, conditions ignored, and the filter names it defines. */
const fileCache = new Map<string, { hash: string; includes: string[]; filters: string[] }>();

function expandPath(p: string, from: string): string {
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  if (p.startsWith("~")) throw new Error(`git include of another user's folder, not read by the shield: refused (${p}, in ${from})`);
  if (p.startsWith("%(")) throw new Error(`git include relative to git's installation (${p}, in ${from}), not read by the shield: refused`);
  return isAbsolute(p) ? p : resolve(dirname(from), p);
}

/**
 * For reading one config file alone: git reads its "early" config, includes and all, before any command, and an
 * include of a pipe would hang it. No global or system config, and no repository around the filesystem root.
 */
const ALONE: NodeJS.ProcessEnv = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: NULL_DEVICE };

/** Missing is fine; anything but a regular file (a pipe would hang the server) is refused. */
function isConfigFile(file: string): boolean {
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st) return false;
  if (!st.isFile()) throw new Error(`git config file that is not a regular file: refused (${file})`);
  return true;
}

async function readConfigFile(file: string, raw: RawGit): Promise<{ includes: string[]; filters: string[] }> {
  if (!isConfigFile(file)) return { includes: [], filters: [] };
  const text = readFileSync(file, "utf8");
  const hash = createHash("sha256").update(text).digest("hex");
  const hit = fileCache.get(file);
  if (hit?.hash === hash) return hit;
  // git parses the file, every include form and condition alike; its conditions are not evaluated here. It runs
  // from the filesystem root, so that no folder around the file changes how it reads it, and a failure refuses.
  const where = parse(resolve(file)).root;
  const ask = async (args: string[]) => {
    const r = await raw(where, ["config", "--file", file, "-z", ...args], ALONE);
    if (r.code !== 0 && r.code !== 1) throw new Error(`git could not read the config file ${file}: refused (${r.stderr.trim()})`);
    return r.stdout.split("\0").filter(Boolean);
  };
  const includes = (await ask(["--get-regexp", "^include(if\\..*)?\\.path$"])).map((e) => expandPath(e.slice(e.indexOf("\n") + 1), file));
  const filters = (await ask(["--name-only", "--get-regexp", "^filter\\."])).map((k) => k.split(".").slice(1, -1).join("."));
  const value = { hash, includes, filters };
  fileCache.set(file, value);
  return value;
}

/**
 * Filter names defined in `files` and in every file they include, whatever the include's condition: an
 * `includeIf "gitdir:…"` may apply only in a copy, where the main repository's listing cannot see it. Also returns
 * every file visited, read or missing.
 */
async function includedFilters(files: string[], raw: RawGit): Promise<{ names: string[]; visited: string[] }> {
  const seen = new Set<string>();
  const names: string[] = [];
  const visit = async (file: string, depth: number) => {
    if (seen.has(file) || depth > 10) return;
    seen.add(file);
    const f = await readConfigFile(file, raw);
    names.push(...f.filters);
    for (const next of f.includes) await visit(next, depth + 1);
  };
  for (const file of files) await visit(file, 0);
  return { names, visited: [...seen] };
}

/** Hash of the content of `files` (a missing file counts too) and of git's own environment. */
function stampOf(files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const [k, v] of Object.entries(process.env).filter(([k]) => k.toUpperCase().startsWith("GIT_")).sort()) hash.update(`${k}=${v}\0`);
  for (const file of files) {
    let content: Buffer | string;
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st) content = "\0missing";
    else if (!st.isFile()) content = `\0special ${st.mode} ${st.ino}`;
    else content = readFileSync(file);
    hash.update(file).update("\0").update(content).update("\0");
  }
  return hash.digest("hex");
}

/**
 * The git folder and common folder git would find from `cwd`, found without starting git: `.git` as a folder, or
 * as a file naming one, in `cwd` or above, and the `commondir` of a linked worktree.
 */
function gitFoldersOf(cwd: string): { own: string; common: string } | null {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const dotgit = join(d, ".git");
    // As git does: a link is followed, and a folder that is not a git folder (no HEAD) is passed over.
    const st = statSync(dotgit, { throwIfNoEntry: false });
    let own: string | undefined;
    if (st?.isDirectory() && statSync(join(dotgit, "HEAD"), { throwIfNoEntry: false })) own = dotgit;
    else if (st?.isFile()) {
      const m = /^gitdir: (.+)$/m.exec(readFileSync(dotgit, "utf8"));
      if (m) own = resolve(d, m[1]!.trim());
    }
    if (own) {
      const commondir = join(own, "commondir");
      const common = statSync(commondir, { throwIfNoEntry: false })?.isFile() ? resolve(own, readFileSync(commondir, "utf8").trim()) : own;
      return { own, common };
    }
    if (dirname(d) === d) return null;
  }
}

/**
 * Every config file git would read from `cwd`, includes followed by the shield, which refuses an include that is
 * not a regular file: git itself, reading it at startup, would hang on a pipe. No git runs in `cwd` before this.
 */
async function configFiles(cwd: string, raw: RawGit): Promise<{ names: string[]; visited: string[] }> {
  const dirs = gitFoldersOf(cwd);
  const repo = dirs ? [join(dirs.common, "config"), join(dirs.common, "config.worktree"), join(dirs.own, "config.worktree")] : [];
  return includedFilters([...new Set([...configCandidates(), ...repo])], raw);
}

/**
 * The inspection of each folder, kept while no file that can change git's view of the config changed: every
 * config file read or included (conditions ignored), the places git looks for one even if absent, and `HEAD`, on
 * which an `onbranch` include depends. Checking costs reading files, not starting git.
 */
const inspections = new Map<string, { files: string[]; stamp: string; result: Inspection }>();

function configCandidates(): string[] {
  const home = homedir();
  const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return [join(home, ".gitconfig"), join(xdg, "git", "config"), "/etc/gitconfig", process.env.GIT_CONFIG_GLOBAL ?? "", process.env.GIT_CONFIG_SYSTEM ?? ""].filter(Boolean);
}

/**
 * Reads the effective config: the filter drivers to empty, including those that only an included file defines,
 * whether the repository is a partial clone, and the fetch blockers. A name outside the safe alphabet is refused.
 * Git LFS keeps its commands only when the user's global or system config sets them and the repository's own
 * config names no LFS program.
 */
export async function inspect(cwd: string, raw: RawGit, fresh = false): Promise<Inspection> {
  const hit = inspections.get(cwd);
  if (!fresh && hit && stampOf(hit.files) === hit.stamp) return hit.result;
  const included = await configFiles(cwd, raw);
  const dirs = await raw(cwd, ["rev-parse", "--git-common-dir", "--git-dir", "--show-toplevel"]);
  const [common, own, top] = dirs.code === 0 ? dirs.stdout.trim().split("\n").map((d) => resolve(cwd, d)) : [];
  const configs = common && own ? [join(common, "config"), join(common, "config.worktree"), join(own, "config.worktree")] : [];
  // What decides which repository and which config git reads from here: the gitfile, `commondir`, `HEAD`.
  const layout = common && own ? [join(own, "HEAD"), join(own, "commondir"), join(own, "gitdir"), ...(top ? [join(top, ".git")] : [])] : [];
  // Stamped before the listing: a change made while it runs makes the next call read again.
  const before = stampOf([...configCandidates(), ...configs, ...layout]);
  const entries = await listConfig(cwd, raw);
  const own_ = (e: ConfigEntry) => e.scope === "local" || e.scope === "worktree";
  const origins = [...new Set(entries.filter((e) => e.origin.startsWith("file:")).map((e) => resolve(cwd, e.origin.slice(5))))];
  const more = await includedFilters(origins.filter((o) => !included.visited.includes(o)), raw);
  const filterEntries = entries.filter((e) => /^filter\./i.test(e.key));
  const names = new Set([...filterEntries.map((e) => e.key.split(".").slice(1, -1).join(".")), ...included.names, ...more.names]);
  const fetchBlockers = entries
    .filter((e) => own_(e) && ((e.value.trim() !== "" && FETCH_KEY_RE.test(e.key)) || (TLS_OFF_RE.test(e.key) && /^(false|0|no|off)$/i.test(e.value.trim()))))
    .map((e) => e.key);
  // git-lfs reads the repository's config for its transfers: its ssh command and credential helper too.
  const lfsTrusted =
    fetchBlockers.length === 0 &&
    filterEntries.filter((e) => /^filter\.lfs\./i.test(e.key)).every((e) => !own_(e) && (!/\.(smudge|clean|process)$/i.test(e.key) || LFS_COMMAND_RE.test(e.value.trim()))) &&
    !entries.some((e) => own_(e) && LFS_PROGRAM_RE.test(e.key));
  const overrides: [string, string][] = [];
  for (const name of names) {
    if (!FILTER_NAME_RE.test(name)) throw new Error(`Git filter with a refused name: ${JSON.stringify(name)}`);
    if (name === "lfs" && lfsTrusted) continue;
    overrides.push([`filter.${name}.clean`, ""], [`filter.${name}.smudge`, ""], [`filter.${name}.process`, ""], [`filter.${name}.required`, "false"]);
  }
  const result: Inspection = {
    overrides,
    fetchBlockers,
    partialClone: entries.some((e) => PARTIAL_CLONE_RE.test(e.key) && !/^(false|0|no|off)?$/i.test(e.value.trim())),
  };
  const files = [...new Set([...configCandidates(), ...configs, ...layout, ...origins, ...included.visited, ...more.visited])].sort();
  const now = stampOf(files);
  // Kept only if nothing changed while it was read; otherwise the next call reads again.
  if (stampOf([...configCandidates(), ...configs, ...layout]) === before) inspections.set(cwd, { files, stamp: now, result });
  else inspections.delete(cwd);
  return result;
}

/** Subcommands that never read an object, hence never fetch one, and need no inspection. */
const NO_INSPECTION = new Set(["config", "--version", "var"]);

/**
 * Arguments and config overrides for one shielded call, or a refusal: a partial clone is refused outright, a
 * fetch is refused when the repository's own config names a program for it, and the filter drivers are those of
 * the current config on every call that writes or compares files.
 */
export async function prepareCall(cwd: string, args: readonly string[], raw: RawGit): Promise<{ argv: string[]; overrides: [string, string][]; env: NodeJS.ProcessEnv }> {
  const argv = shieldArgs(args);
  const env = copyEnv(cwd);
  if (NO_INSPECTION.has(subcommandOf(args) ?? "")) return { argv, overrides: [], env };
  // A call that writes or compares files, or fetches, reads the config again: the cache serves reads only.
  const seen = await inspect(cwd, raw, writesFiles(args) || isFetch(args));
  if (seen.partialClone) throw new Error("partial clone: refused, reading an object could fetch it with the repository's own transport settings. Use a full clone.");
  if (isFetch(args) && seen.fetchBlockers.length > 0) throw new Error(`fetch refused: the repository's own config names a program or a proxy for it, or turns TLS checks off (${seen.fetchBlockers.join(", ")}). Only your global config may.`);
  return { argv, overrides: writesFiles(args) ? seen.overrides : [], env };
}

/**
 * A copy of `repo` at `sha` in `path` that shares nothing with the user's git folder: its own config, hooks,
 * index and refs, the objects only read through `--shared`. Code run there can damage that copy, which is deleted
 * afterwards, never the repository it came from. Branches, tags and remote branches are copied as names, so that
 * the copy resolves them as the repository does. `run` is the shielded git.
 */
export async function isolatedCopy(repo: string, path: string, sha: string, run: RawGit): Promise<void> {
  const r = await run(dirname(path), ["clone", "--quiet", "--no-checkout", "--shared", "--", repo, path]);
  if (r.code !== 0) throw new Error(`Cannot create the copy: ${r.stderr.trim()}`);
  madeCopies.add(resolve(path));
  // Written by the server only, in the copy it just made: what tells a copy from a repository.
  writeFileSync(join(path, ".git", COPY_MARKER), resolve(path), { flag: "wx", mode: 0o600 });
  await refreshCopyRefs(repo, path, run);
  const c = await run(path, ["checkout", "--quiet", "--detach", sha]);
  if (c.code !== 0) throw new Error(`Cannot check out the copy: ${c.stderr.trim()}`);
}

const COPY_MARKER = "proofbench-copy";

/**
 * The copies this process made. Git in one of them always runs with `GIT_DIR` and `GIT_WORK_TREE` naming it: a
 * `core.worktree` or a `.git` file the tested code wrote there cannot send a clean or a reset elsewhere. Kept in
 * memory, where the tested code cannot add a folder of its choice.
 */
const madeCopies = new Set<string>();

export function forgetCopy(path: string): void {
  madeCopies.delete(resolve(path));
}

/** For a copy this process made: the environment that pins git to it, after checking its `.git` is still its own. */
export function copyEnv(cwd: string): NodeJS.ProcessEnv {
  const path = resolve(cwd);
  if (!madeCopies.has(path)) return {};
  const dotgit = join(path, ".git");
  const st = lstatSync(dotgit, { throwIfNoEntry: false });
  if (!st?.isDirectory() || realpathSync(dotgit) !== join(realpathSync(path), ".git")) {
    throw new Error(`The tested code replaced the copy's git folder (${dotgit}): refused, nothing is run there.`);
  }
  return { GIT_DIR: dotgit, GIT_WORK_TREE: path };
}

/** The repository's branches, tags and remote branches, as they are now, copied into the copy as names. */
export async function refreshCopyRefs(repo: string, path: string, run: RawGit): Promise<void> {
  const r = await run(path, ["fetch", "--quiet", "--no-tags", "--update-head-ok", repo, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*", "+refs/remotes/*:refs/remotes/*"]);
  if (r.code !== 0) throw new Error(`Cannot copy the references: ${r.stderr.trim()}`);
}

/**
 * A copy this process made, whose `.git` is still a real folder of its own holding the marker written when it was
 * made. A linked worktree, a real repository, or a folder the tested code repointed is refused, even inside the
 * copies folder.
 */
export async function assertIsolatedCopy(path: string, _run: RawGit): Promise<void> {
  const expected = join(resolve(path), ".git");
  let ok = madeCopies.has(resolve(path));
  try {
    copyEnv(path);
  } catch {
    ok = false;
  }
  const marker = ok && lstatSync(join(expected, COPY_MARKER), { throwIfNoEntry: false })?.isFile() ? readFileSync(join(expected, COPY_MARKER), "utf8") : null;
  if (!ok || marker !== resolve(path)) {
    throw new Error(`Refused, this path is not a copy the servers made in their worktrees folder: ${path}`);
  }
}

const GIT_CONFIG_RE = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/;

/** `env` with `keys` added after the user's own `GIT_CONFIG_*` pairs, which stay: later pairs win. */
export function withConfig(env: NodeJS.ProcessEnv, keys: readonly [string, string][]): NodeJS.ProcessEnv {
  if (keys.length === 0) return env;
  const count = Number(env.GIT_CONFIG_COUNT ?? "0");
  const base = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  const out: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !GIT_CONFIG_RE.test(k) || /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/.test(k) && Number(k.split("_").at(-1)) < base));
  keys.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${base + i}`] = key;
    out[`GIT_CONFIG_VALUE_${base + i}`] = value;
  });
  out.GIT_CONFIG_COUNT = String(base + keys.length);
  return out;
}

/**
 * What the tested code can change to make git run something later, put back after every run. In each git folder
 * (the repository's, each linked worktree's, each submodule's) everything is recorded and put back except what git
 * itself changes while code runs: an allowlist, so that a file git reads and nobody thought of (`commondir`, …) is
 * undone too. The folders hooks can come from are recorded whole: the one `core.hooksPath` names, as each work tree
 * resolves it, and the target of a link in place of `hooks` or `info`. Also the work tree's `.git` file and the
 * files the config includes. Read and written with lstat: a link is recorded as a link and replaced, never followed
 * for writing, and every folder is recognised by its inode before anything is written.
 */
type ControlEntry =
  /** `data` is null for a file too large to keep: it is compared by size and date, and cannot be put back. */
  | { kind: "file"; data: Buffer | null; mode: number; size: number; mtimeMs: number }
  | { kind: "link"; target: string }
  | { kind: "dir"; children: Map<string, ControlEntry> }
  | { kind: "other" }
  | null;

/** What git changes in its folder while code runs (commits, checkouts, bisects, fetches, gc, LFS and annex caches). */
const GIT_MAY_CHANGE = new Set([
  "objects", "refs", "logs", "packed-refs", "index", "HEAD", "ORIG_HEAD", "FETCH_HEAD", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE",
  "MERGE_RR", "CHERRY_PICK_HEAD", "REVERT_HEAD", "AUTO_MERGE", "SQUASH_MSG", "COMMIT_EDITMSG",
  "rr-cache", "shallow", "gc.pid", "gc.log", "lfs", "annex",
  // Folders of other git folders, recorded as places of their own.
  "worktrees", "modules",
]);
const gitMayChange = (name: string) =>
  GIT_MAY_CHANGE.has(name) ||
  /^(BISECT_|NOTES_MERGE_|sharedindex\.|fsmonitor--daemon)/.test(name) ||
  ["REBASE_HEAD", "MERGE_AUTOSTASH"].includes(name) ||
  name.endsWith(".lock");
/**
 * Inside what git may change, what the user's later git would act on: a new alternate object store, replace refs.
 * A rebase or a cherry-pick (`rebase-merge`, `rebase-apply`, `sequencer`) is recorded whole like any other folder:
 * the run neither starts one nor changes the one in progress.
 */
const WATCHED_INSIDE = [join("objects", "info", "alternates"), join("objects", "info", "http-alternates"), join("refs", "replace")];
/** Folders of other git folders: one that appears during the run is removed. */
const GIT_FOLDER_LISTS = ["modules", "worktrees"];

const MAX_KEPT_BYTES = 8 * 1024 * 1024;

interface Place {
  /** Absolute path of the folder. */
  path: string;
  /** How the result names what is under it: the main git folder is "". */
  name: string;
  /** `null`: the folder did not exist; whatever appears there under `names`, or the folder itself, is removed. */
  id: { dev: number; ino: number } | null;
  /** A git folder: what git changes there is left alone. */
  git: boolean;
  /** Only these names are watched; otherwise the whole folder. */
  names?: string[];
  entries: Map<string, ControlEntry>;
  /** For a git folder: what `modules/` and `worktrees/` held. */
  listed?: Record<string, string[]>;
}

export interface GitControl {
  cwd: string;
  dir: string;
  places: Place[];
}

function entryAt(p: string, depth = 0): ControlEntry {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) return { kind: "link", target: readlinkSync(p) };
  if (st.isFile()) return { kind: "file", data: st.size > MAX_KEPT_BYTES ? null : readFileSync(p), mode: st.mode, size: st.size, mtimeMs: st.mtimeMs };
  // No link is followed, so there is no cycle; the bound only stops a pathological tree.
  if (st.isDirectory()) return { kind: "dir", children: new Map(depth > 64 ? [] : readdirSync(p).map((n) => [n, entryAt(join(p, n), depth + 1)])) };
  return { kind: "other" };
}

function sameEntry(a: ControlEntry, b: ControlEntry): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "file" && b.kind === "file") {
    if (a.data === null || b.data === null) return a.mode === b.mode && a.size === b.size && a.mtimeMs === b.mtimeMs;
    return a.mode === b.mode && a.data.equals(b.data);
  }
  if (a.kind === "link" && b.kind === "link") return a.target === b.target;
  if (a.kind === "dir" && b.kind === "dir") {
    return [...new Set([...a.children.keys(), ...b.children.keys()])].every((n) => sameEntry(a.children.get(n) ?? null, b.children.get(n) ?? null));
  }
  return true;
}

/** Removes what is at `p` without following it (a link goes, not its target), then recreates the entry. */
function putEntry(p: string, e: ControlEntry): void {
  if (e?.kind === "file" && e.data === null) throw new Error(`The tested code changed ${p}, too large to have been kept: it was not put back. Check it.`);
  rmSync(p, { recursive: true, force: true });
  if (e === null || e.kind === "other") return;
  if (e.kind === "file") writeFileSync(p, e.data!, { mode: e.mode, flag: "wx" });
  else if (e.kind === "link") symlinkSync(e.target, p);
  else {
    mkdirSync(p);
    for (const [name, child] of e.children) putEntry(join(p, name), child);
  }
}

/** A real folder (not a link) at `p`, with that identity. */
function isFolder(p: string, dev: number, ino: number): boolean {
  const st = lstatSync(p, { throwIfNoEntry: false });
  return st !== undefined && st.isDirectory() && st.dev === dev && st.ino === ino;
}

function namesIn(path: string, place: Pick<Place, "git" | "names">): string[] {
  const all = place.names ?? (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(path) : []);
  return all.filter((n) => !place.git || !gitMayChange(n));
}

function placeAt(path: string, name: string, opts: { git?: boolean; names?: string[] } = {}): Place | null {
  const st = lstatSync(path, { throwIfNoEntry: false });
  const base = { path, name, git: opts.git === true, ...(opts.names ? { names: opts.names } : {}) };
  if (!st) return { ...base, id: null, entries: new Map() };
  if (!st.isDirectory()) return null;
  const place: Place = { ...base, id: { dev: st.dev, ino: st.ino }, entries: new Map(namesIn(path, base).map((n) => [n, entryAt(join(path, n))])) };
  if (base.git) {
    place.listed = Object.fromEntries(GIT_FOLDER_LISTS.map((d) => [d, lstatSync(join(path, d), { throwIfNoEntry: false })?.isDirectory() ? readdirSync(join(path, d)) : []]));
    for (const inside of WATCHED_INSIDE) place.entries.set(inside, entryAt(join(path, inside)));
  }
  return place;
}

/** Submodule git folders: `modules/<name>`, nested at any depth. */
function moduleFolders(dir: string, at = "modules", depth = 0): string[] {
  if (depth > 5 || !lstatSync(join(dir, at), { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(join(dir, at), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .flatMap((d) => {
      const sub = join(at, d.name);
      return lstatSync(join(dir, sub, "config"), { throwIfNoEntry: false })?.isFile() ? [sub, ...moduleFolders(dir, join(sub, "modules"), depth + 1)] : moduleFolders(dir, sub, depth + 1);
    });
}

/** A path the result can name: relative to the git folder or a work tree when under it. */
function labelFor(path: string, dir: string, tops: string[]): string {
  for (const base of [dir, ...tops]) {
    const rel = relative(base, path);
    if (!rel.startsWith("..") && !isAbsolute(rel)) return rel.split("\\").join("/");
  }
  return path.split("\\").join("/");
}

export async function readGitControl(cwd: string, raw: RawGit): Promise<GitControl> {
  await configFiles(cwd, raw);
  const r = await raw(cwd, ["rev-parse", "--git-common-dir", "--show-toplevel"]);
  if (r.code !== 0) throw new Error(`git rev-parse failed: ${r.stderr}`.trim());
  const [dir, top] = r.stdout.trim().split("\n").map((d) => resolve(cwd, d)) as [string, string];
  const gitFolders = [dir];
  // Every linked worktree, and the work tree it names in its `gitdir` file.
  const worktrees = lstatSync(join(dir, "worktrees"), { throwIfNoEntry: false })?.isDirectory() ? readdirSync(join(dir, "worktrees")).map((n) => join(dir, "worktrees", n)) : [];
  gitFolders.push(...worktrees, ...moduleFolders(dir).map((m) => join(dir, m)));
  const tops = [basename(dir) === ".git" ? dirname(dir) : null, ...worktrees.map((w) => {
    try {
      return dirname(resolve(w, readFileSync(join(w, "gitdir"), "utf8").trim()));
    } catch {
      return null;
    }
  })].filter((t): t is string => t !== null);
  const label = (p: string) => labelFor(p, dir, tops);
  const places: (Place | null)[] = gitFolders.map((g) => placeAt(g, label(g), { git: true }));
  // A repository nested in the work tree (a submodule with its own `.git` folder): a git folder like the others.
  const gitlinks = (await raw(cwd, ["ls-files", "-s", "-z"])).stdout.split("\0").filter((e) => e.startsWith("160000 "));
  for (const entry of gitlinks) {
    const nested = join(top, entry.slice(entry.indexOf("\t") + 1), ".git");
    if (lstatSync(nested, { throwIfNoEntry: false })?.isDirectory()) places.push(placeAt(nested, label(nested), { git: true }));
  }
  // A link in place of `hooks` or `info`: what it leads to is recorded too, whole, and written only there.
  for (const g of gitFolders) {
    for (const name of ["hooks", "info"]) {
      const p = join(g, name);
      if (!lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      const real = statSync(p, { throwIfNoEntry: false })?.isDirectory() ? realpathSync(p) : null;
      if (real) places.push(placeAt(real, label(real)));
    }
  }
  // A linked worktree's `.git` is a file naming its git folder: repointed, the next git call would read another repository.
  for (const t of new Set([top, ...tops])) {
    if (lstatSync(join(t, ".git"), { throwIfNoEntry: false })?.isFile()) places.push(placeAt(t, t === top ? "" : label(t), { names: [".git"] }));
  }
  // `core.hooksPath` as each work tree resolves it; the shield sets its own on the command line. The copy the
  // tested code runs in is left out: its tracked hooks change with every checkout, and no git runs hooks there.
  const listed = (await raw(cwd, ["config", "--show-scope", "--get-all", "core.hooksPath"])).stdout.split("\n").filter(Boolean);
  const hooksPath = listed.map((l) => l.split("\t")).filter(([scope]) => scope !== "command").at(-1)?.[1]?.trim() ?? "";
  if (hooksPath) {
    const ownCopy = basename(dir) === ".git" && dirname(dir) !== top ? top : null;
    for (const t of new Set(tops)) {
      if (t === ownCopy) continue;
      const full = hooksPath.startsWith("~/") ? join(homedir(), hooksPath.slice(2)) : resolve(t, hooksPath);
      if (full === join(dir, "hooks")) continue;
      const real = existsSync(full) ? realpathSync(full) : full;
      places.push(placeAt(real, label(real)));
    }
  }
  // Files the repository's config includes, wherever they are, even those whose folder does not exist yet.
  const included = new Set<string>();
  const walk = async (file: string, depth: number) => {
    if (depth > 10) return;
    for (const next of (await readConfigFile(file, raw)).includes) {
      if (included.has(next)) continue;
      included.add(next);
      await walk(next, depth + 1);
    }
  };
  for (const g of gitFolders) for (const f of ["config", "config.worktree"]) await walk(join(g, f), 0);
  for (const file of included) {
    const folder = existsSync(dirname(file)) ? realpathSync(dirname(file)) : dirname(file);
    places.push(placeAt(folder, label(folder), { names: [basename(file)] }));
  }
  return { cwd, dir, places: places.filter((p): p is Place => p !== null) };
}

/** The git folder, where it was, or moved back there; otherwise a refusal that touches nothing. */
async function locate(before: GitControl, raw: RawGit): Promise<string[]> {
  const top = before.places[0]!.id!;
  if (isFolder(before.dir, top.dev, top.ino)) return [];
  // A real folder at the same path (a copy of the git folder put in its place): put back into it, at that path.
  const same = lstatSync(before.dir, { throwIfNoEntry: false });
  if (same?.isDirectory()) return ["git folder replaced by another folder: put back into it"];
  const found = await raw(before.cwd, ["rev-parse", "--git-common-dir"]);
  const moved = found.code === 0 ? resolve(before.cwd, found.stdout.trim()) : null;
  const at = lstatSync(before.dir, { throwIfNoEntry: false });
  if (moved && moved !== before.dir && isFolder(moved, top.dev, top.ino) && !at?.isDirectory()) {
    if (at) rmSync(before.dir, { force: true });
    renameSync(moved, before.dir);
    return [`git folder moved back from ${moved}`];
  }
  throw new Error(`The tested code replaced or moved the repository's git folder (${before.dir}): nothing was put back. Check it before running git there.`);
}

/** Puts `old` back at `p`, descending into folders that are folders on both sides, and names what changed. */
function putBack(p: string, label: string, old: ControlEntry, changed: string[]): void {
  const now = entryAt(p);
  if (sameEntry(now, old)) return;
  if (now?.kind === "dir" && old?.kind === "dir") {
    for (const n of [...new Set([...now.children.keys(), ...old.children.keys()])].sort()) putBack(join(p, n), `${label}/${n}`, old.children.get(n) ?? null, changed);
    return;
  }
  changed.push(label);
  putEntry(p, old);
}

/** Puts back what changed and returns the paths, relative to the git folder or the work tree. */
export async function restoreGitControl(before: GitControl, raw: RawGit): Promise<string[]> {
  const changed = await locate(before, raw);
  const errors: string[] = [];
  const join2 = (a: string, b: string) => (a ? `${a}/${b}` : b);
  const attempt = (f: () => void) => {
    try {
      f();
    } catch (e) {
      errors.push((e as Error).message);
    }
  };
  for (const place of before.places) {
    const st = lstatSync(place.path, { throwIfNoEntry: false });
    if (!place.id) {
      if (!st) continue;
      if (!st.isDirectory() || !place.names) {
        changed.push(place.name);
        attempt(() => rmSync(place.path, { recursive: true, force: true }));
        continue;
      }
      for (const n of place.names) attempt(() => putBack(join(place.path, n), join2(place.name, n), null, changed));
      continue;
    }
    // Gone: nothing of it can run any more (a worktree or a submodule removed meanwhile).
    if (!st) continue;
    if (!st.isDirectory()) {
      // A link or a file in place of the folder: removed, never followed, and the folder made again, empty.
      changed.push(place.name || ".");
      attempt(() => {
        rmSync(place.path, { force: true });
        mkdirSync(place.path);
      });
    }
    // A real folder at that path, even another one than recorded (a copy put in its place): put back into it.
    for (const n of [...new Set([...namesIn(place.path, place), ...place.entries.keys()])].sort()) {
      attempt(() => putBack(join(place.path, n), join2(place.name, n), place.entries.get(n) ?? null, changed));
    }
    for (const [folder, names] of Object.entries(place.listed ?? {})) {
      const now = lstatSync(join(place.path, folder), { throwIfNoEntry: false })?.isDirectory() ? readdirSync(join(place.path, folder)) : [];
      for (const n of now.filter((x) => !names.includes(x))) {
        changed.push(join2(place.name, `${folder}/${n}`));
        attempt(() => rmSync(join(place.path, folder, n), { recursive: true, force: true }));
      }
    }
  }
  // Everything else is put back before a file that could not be is reported.
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return changed;
}
