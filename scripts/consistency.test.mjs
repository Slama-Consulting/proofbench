// Checks that hold across the servers: the shared modules are identical copies, every server, package and
// manifest gives the release version, the bundle checksums match the bundles, and the audit log verifier sees a broken chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyAudit } from "./audit-verify.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const servers = readdirSync(join(root, "mcp"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

test("each shared module is the same file in every server that has it", () => {
  for (const name of ["shield.ts", "guard.ts", "run.ts", "sandbox.ts"]) {
    const copies = servers.map((s) => join(root, "mcp", s, "src", name)).filter(existsSync);
    assert.ok(copies.length >= 2, `${name}: at least two copies`);
    const [first, ...rest] = copies.map((p) => readFileSync(p, "utf8"));
    for (const [i, text] of rest.entries()) assert.equal(text, first, `${copies[i + 1]} differs from ${copies[0]}`);
  }
});

test("every server, package and manifest gives the release version", () => {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const json = (...p) => JSON.parse(readFileSync(join(root, ...p), "utf8"));
  for (const s of servers) {
    const source = readFileSync(join(root, "mcp", s, "src", "server.ts"), "utf8");
    assert.match(source, new RegExp(`name: "${s}", version: "${version.split(".").join("\\.")}"`), s);
    assert.equal(json("mcp", s, "package.json").version, version, `mcp/${s}/package.json`);
    const lock = json("mcp", s, "package-lock.json");
    assert.equal(lock.version, version, `mcp/${s}/package-lock.json`);
    assert.equal(lock.packages[""].version, version, `mcp/${s}/package-lock.json packages[""]`);
  }
  assert.equal(json(".claude-plugin", "plugin.json").version, version, "plugin.json");
  assert.ok(json(".claude-plugin", "marketplace.json").plugins.every((p) => p.version === version), "marketplace.json");
  assert.equal(json("gemini-extension.json").version, version, "gemini-extension.json");
  const lock = json("package-lock.json");
  assert.equal(lock.version, version, "package-lock.json");
  assert.equal(lock.packages[""].version, version, 'package-lock.json packages[""]');
  assert.match(readFileSync(join(root, "mcp", "docs-lookup", "src", "http.ts"), "utf8"), new RegExp(`docs-lookup/${version.split(".").join("\\.")}"`));
});

test("bundle/SHA256SUMS lists every bundle with its hash", () => {
  const lines = readFileSync(join(root, "bundle", "SHA256SUMS"), "utf8").trim().split("\n");
  const bundles = readdirSync(join(root, "bundle")).filter((f) => f.endsWith(".mjs")).sort();
  assert.deepEqual(lines.map((l) => l.split("  ")[1]).sort(), bundles);
  for (const line of lines) {
    const [hash, file] = line.split("  ");
    assert.equal(hash, sha256(readFileSync(join(root, "bundle", file))), file);
  }
});

test("the audit verifier accepts an intact chain and names the line after a removed one", () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-"));
  try {
    const lines = [];
    let prev = null;
    for (let seq = 1; seq <= 3; seq++) {
      const line = JSON.stringify({ at: "2026-12-13T00:00:00.000Z", server: "workflow-gate", pid: 7, seq, action: "gate_run", detail: {}, prev });
      lines.push(line);
      prev = sha256(line);
    }
    const file = join(dir, "audit.log");
    writeFileSync(file, `${lines.join("\n")}\n`);
    assert.deepEqual(verifyAudit(readFileSync(file, "utf8")), []);
    writeFileSync(file, `${[lines[0], lines[2]].join("\n")}\n`);
    assert.match(verifyAudit(readFileSync(file, "utf8")).join("\n"), /line 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
