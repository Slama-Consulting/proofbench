// The stop switch and the audit log. The same file lives in every server that runs code or uses the user's
// credentials: scripts/consistency.test.mjs fails if the copies differ.
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** While this file exists, nothing runs code or sends an authenticated request. Read on every action. */
export function stopFile(): string {
  return process.env.PROOFBENCH_STOP_FILE || join(homedir(), ".proofbench", "STOP");
}

export function auditFile(): string {
  return process.env.PROOFBENCH_AUDIT_FILE || join(homedir(), ".proofbench", "audit.log");
}

/** Hash of the last line this process wrote, per file: each line names the one before it. */
const last = new Map<string, { hash: string; seq: number }>();

/**
 * Refuses the action while the stop file exists, otherwise appends one JSON line to the audit log, before the
 * action runs. Each line carries the hash of this process's previous line: a line removed or edited breaks the
 * chain (`scripts/audit-verify.mjs`). `detail` must already be masked.
 */
export function guard(server: string, action: string, detail: Record<string, unknown>): void {
  const stop = stopFile();
  if (existsSync(stop)) throw new Error(`Proofbench stopped by ${stop}: nothing runs while that file exists. Delete it to resume.`);
  const file = auditFile();
  const before = last.get(file);
  const line = JSON.stringify({ at: new Date().toISOString(), server, pid: process.pid, seq: (before?.seq ?? 0) + 1, action, detail, prev: before?.hash ?? null });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${line}\n`, { encoding: "utf8", mode: 0o600 });
  // The mode above only applies to a new file.
  if (!before && process.platform !== "win32") chmodSync(file, 0o600);
  last.set(file, { hash: createHash("sha256").update(line).digest("hex"), seq: (before?.seq ?? 0) + 1 });
}

/**
 * A file that decides what runs or where a token goes must be its owner's alone: not writable by group or others,
 * and owned by the user running the server. Windows has no such mode bits.
 */
export function assertOwnFile(path: string, what: string): void {
  if (process.platform === "win32" || !existsSync(path)) return;
  const st = statSync(path);
  if ((st.mode & 0o022) !== 0) throw new Error(`${what} is writable by other users: refused (${path}). Run chmod 600 on it.`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${what} belongs to another user: refused (${path}).`);
}
