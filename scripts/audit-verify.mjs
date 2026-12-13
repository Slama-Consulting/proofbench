// Checks ~/.proofbench/audit.log (or the file given): within each server process, every line must name the hash
// of the one before it. A removed or edited line breaks its chain; removing the last lines of a chain is not seen.
//   node scripts/audit-verify.mjs [file]
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function verifyAudit(text) {
  const problems = [];
  const chains = new Map();
  text.split("\n").forEach((line, i) => {
    if (line === "") return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      problems.push(`line ${i + 1}: not JSON`);
      return;
    }
    const key = `${entry.server}/${entry.pid}`;
    const last = chains.get(key);
    // A process that restarts with the same pid starts a new chain at seq 1.
    const expected = entry.seq === 1 ? { seq: 1, prev: null } : { seq: (last?.seq ?? 0) + 1, prev: last?.hash ?? null };
    if (entry.seq !== expected.seq || entry.prev !== expected.prev) problems.push(`line ${i + 1}: chain of ${key} broken (seq ${entry.seq})`);
    chains.set(key, { seq: entry.seq, hash: createHash("sha256").update(line).digest("hex") });
  });
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? join(homedir(), ".proofbench", "audit.log");
  const problems = verifyAudit(readFileSync(file, "utf8"));
  for (const p of problems) console.log(p);
  console.log(problems.length === 0 ? `${file}: every chain is intact` : `${file}: ${problems.length} problem(s)`);
  process.exit(problems.length === 0 ? 0 : 1);
}
