// Measures the routing of the Proofbench skills: for each request of evals/routing.jsonl, runs `claude -p` with this
// repository as plugin and records the first skill the agent loads. It costs tokens and is not run by CI or
// test-all: it is a measurement, not a test, and its exit code is 0 unless the runner itself fails.
//
//   node scripts/eval-skills.mjs [--only id,id] [--limit N] [--concurrency N] [--model M] [--out file.json]
//                                [--timeout seconds] [--user-settings]
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { confusionTable, firstSkill, metrics, pct } from "./eval-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CASES = join(root, "evals", "routing.jsonl");
const IS_WIN = process.platform === "win32";

function options(argv) {
  const o = { only: null, limit: null, concurrency: 2, model: null, out: null, timeoutS: 240, userSettings: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--only") o.only = new Set(value().split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--limit") o.limit = positive(value(), a);
    else if (a === "--concurrency") o.concurrency = positive(value(), a);
    else if (a === "--model") o.model = value();
    else if (a === "--out") o.out = resolve(value());
    else if (a === "--timeout") o.timeoutS = positive(value(), a);
    else if (a === "--user-settings") o.userSettings = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return o;
}

function positive(raw, name) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
}

function loadCases() {
  return readFileSync(CASES, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l, i) => {
      const c = JSON.parse(l);
      if (typeof c.id !== "string" || typeof c.prompt !== "string" || typeof c.expected !== "string") throw new Error(`evals/routing.jsonl line ${i + 1}: id, prompt and expected are required`);
      return c;
    });
}

/** Claude's own sign-in variables, kept: without them `claude -p` cannot reach the model. */
const AUTH_KEEP = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_VERTEX_PROJECT_ID", "CLOUD_ML_REGION"]);
const SECRET_RE = /TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION/i;
const TRACKER_RE = /^(JIRA|GITLAB|GITHUB|GH|LINEAR|GLAB)_/i;
/** Set by a Claude Code session that runs this script: they would make the child a sub-session of it. */
const PARENT_SESSION_RE = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(?!USE_|OAUTH_TOKEN$).*|CLAUDE_AGENT_SDK_.*|CLAUDE_PREVIEW_.*)$/;

/**
 * The child's environment: no tracker credential and nothing named like a secret, except Claude's own sign-in. A
 * Claude Code session's variables are dropped (its ANTHROPIC_BASE_URL too, which points at that session's host).
 */
export function childEnv(env = process.env) {
  const insideSession = env.CLAUDECODE !== undefined;
  const cloud = env.CLAUDE_CODE_USE_BEDROCK === "1" || env.CLAUDE_CODE_USE_VERTEX === "1";
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (AUTH_KEEP.has(k) || (cloud && /^(AWS|GOOGLE)_/.test(k))) {
      out[k] = v;
      continue;
    }
    if (TRACKER_RE.test(k) || SECRET_RE.test(k) || PARENT_SESSION_RE.test(k)) continue;
    if (insideSession && k === "ANTHROPIC_BASE_URL") continue;
    out[k] = v;
  }
  return out;
}

function claudeArgs(prompt, o) {
  const args = [
    "-p", prompt,
    "--plugin-dir", root,
    "--output-format", "stream-json",
    "--verbose",
    "--max-turns", "3",
    "--allowedTools", "Skill",
    "--disallowedTools", "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Agent",
    "--no-session-persistence",
  ];
  // Without the user's settings, their other plugins and hooks do not compete with Proofbench's skills.
  if (!o.userSettings) args.push("--setting-sources", "project,local");
  if (o.model) args.push("--model", o.model);
  return args;
}

/** One case in a fresh empty folder: the agent sees no repository and has no tool but Skill. */
function runCase(c, o) {
  return new Promise((done) => {
    const cwd = mkdtempSync(join(tmpdir(), "pb-eval-"));
    const started = Date.now();
    let out = "";
    let err = "";
    let timedOut = false;
    const child = spawn("claude", claudeArgs(c.prompt, o), { cwd, env: childEnv(), stdio: ["ignore", "pipe", "pipe"], shell: IS_WIN, detached: !IS_WIN });
    const kill = () => {
      try {
        if (IS_WIN) child.kill();
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutS * 1000);
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (err = (err + d).slice(-2000)));
    const finish = (code, launchError) => {
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      const parsed = firstSkill(out);
      let error = parsed.error;
      if (launchError) error = `launch failed: ${launchError}`;
      else if (timedOut) error = parsed.skill === "none" ? `timed out after ${o.timeoutS}s` : undefined;
      else if (error === undefined && code !== 0 && out.trim() === "") error = `exit ${code}: ${err.trim().slice(0, 200)}`;
      const cost = out.split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m?.type === "result")?.total_cost_usd;
      done({ id: c.id, expected: c.expected, got: parsed.skill, ...(error ? { error } : {}), seconds: Math.round((Date.now() - started) / 1000), ...(typeof cost === "number" ? { costUsd: cost } : {}) });
    };
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (code) => finish(code));
  });
}

async function pool(items, size, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return results;
}

async function main() {
  const o = options(process.argv.slice(2));
  let cases = loadCases();
  if (o.only) cases = cases.filter((c) => o.only.has(c.id));
  if (o.limit) cases = cases.slice(0, o.limit);
  if (cases.length === 0) throw new Error("No case selected");
  console.log(`${cases.length} case(s), concurrency ${o.concurrency}, plugin ${root}${o.model ? `, model ${o.model}` : ""}`);
  const results = await pool(cases, o.concurrency, async (c) => {
    const r = await runCase(c, o);
    const mark = r.error ? "ERR " : r.got === r.expected ? "ok  " : "MISS";
    console.log(`${mark} ${r.id.padEnd(28)} expected ${r.expected.padEnd(17)} got ${r.got.padEnd(17)} ${r.seconds}s${r.error ? `  (${r.error})` : ""}`);
    return r;
  });
  const measured = results.filter((r) => !r.error);
  const m = metrics(measured);
  console.log(`\nMeasured ${measured.length} of ${results.length} case(s); ${results.length - measured.length} left out (no model answer, timeout or failure).`);
  if (measured.length > 0) {
    console.log(`Accuracy: ${m.correct}/${m.total} = ${pct(m.accuracy)}\n`);
    console.log(`${"skill".padEnd(18)}${"expected".padStart(9)}${"routed".padStart(8)}${"correct".padStart(9)}${"precision".padStart(11)}${"recall".padStart(9)}${"F1".padStart(9)}`);
    for (const label of m.labels) {
      const p = m.perLabel[label];
      console.log(`${label.padEnd(18)}${String(p.expected).padStart(9)}${String(p.routed).padStart(8)}${String(p.correct).padStart(9)}${pct(p.precision).padStart(11)}${pct(p.recall).padStart(9)}${pct(p.f1).padStart(9)}`);
    }
    console.log(`\nConfusion matrix (rows: expected, columns: skill loaded first):\n${confusionTable(m)}`);
  }
  const cost = results.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  if (cost > 0) console.log(`\nReported cost: ${cost.toFixed(4)} USD`);
  if (o.out) {
    writeFileSync(o.out, `${JSON.stringify({ at: new Date().toISOString(), model: o.model, results, metrics: m }, null, 2)}\n`);
    console.log(`Results written to ${o.out}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
