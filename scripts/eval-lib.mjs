// Pure scoring for scripts/eval-skills.mjs: reading a `claude -p --output-format stream-json` stream, and the routing
// metrics. Nothing here starts a process, so scripts/eval-lib.test.mjs can test it without calling claude.

/** The names an answer can take besides a Proofbench skill. */
export const NONE = "none";
export const OTHER = "other";
/** The router: loading it says nothing about where the request goes, so the skill it leads to is what counts. */
export const ROUTER = "using-proofbench";

/** Texts `claude -p` answers with when it cannot reach the model: a run that says so measured nothing. */
const AUTH_RE = /not logged in|login expired|run \/login|invalid api key|authentication_error|oauth token (has )?expired/i;

/**
 * Reads the stream-json lines of one `claude -p` run and returns the first skill the agent loaded, the router aside:
 * `using-proofbench` counts only when no other skill follows it.
 * `skill`: a Proofbench skill name without its `proofbench:` prefix, `other` for a skill of another plugin, `none`
 * when no Skill call happened. `error`: set when the run measured nothing (no model answer, failed run); the case
 * is then left out of the metrics rather than counted as `none`.
 */
export function firstSkill(text) {
  let skill = NONE;
  let found = false;
  let router = false;
  let result;
  let malformed = 0;
  let sawAssistant = false;
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      malformed += 1;
      continue;
    }
    if (message === null || typeof message !== "object") continue;
    if (message.type === "result") result = message;
    if (message.type !== "assistant" || !Array.isArray(message.message?.content)) continue;
    sawAssistant = true;
    for (const block of message.message.content) {
      if (found || block?.type !== "tool_use" || block.name !== "Skill") continue;
      const name = skillName(block.input?.skill);
      if (name === ROUTER) {
        router = true;
        continue;
      }
      found = true;
      skill = name;
    }
  }
  if (!found && router) {
    found = true;
    skill = ROUTER;
  }
  const resultText = typeof result?.result === "string" ? result.result : "";
  let error;
  if (!found && AUTH_RE.test(resultText)) error = `no model answer: ${resultText.trim().slice(0, 200)}`;
  else if (!found && result?.is_error === true) error = `run failed: ${result.subtype ?? "error"}`;
  else if (!found && !sawAssistant && result === undefined) error = "empty stream";
  return { skill, ...(error === undefined ? {} : { error }), malformed };
}

/** `proofbench:fix-bug` and `fix-bug` give `fix-bug`; a skill of another plugin gives `other`. */
export function skillName(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return OTHER;
  const name = raw.trim().replace(/^\//, "");
  if (name.startsWith("proofbench:")) return name.slice("proofbench:".length);
  return name.includes(":") ? OTHER : name;
}

/**
 * Metrics over the cases that measured something. `rows`: {expected, got}. Per label: precision (of the cases routed
 * to it, how many expected it), recall (of the cases that expected it, how many were routed to it), F1. A ratio
 * with an empty denominator is `null`, never 0 or 1: there is nothing to measure.
 */
export function metrics(rows) {
  const labels = [...new Set(rows.flatMap((r) => [r.expected, r.got]))].sort();
  const confusion = Object.fromEntries(labels.map((e) => [e, Object.fromEntries(labels.map((g) => [g, 0]))]));
  for (const r of rows) confusion[r.expected][r.got] += 1;
  const perLabel = {};
  for (const label of labels) {
    const tp = confusion[label][label];
    const routed = labels.reduce((n, e) => n + confusion[e][label], 0);
    const expected = labels.reduce((n, g) => n + confusion[label][g], 0);
    const precision = routed === 0 ? null : tp / routed;
    const recall = expected === 0 ? null : tp / expected;
    const f1 = precision === null || recall === null || precision + recall === 0 ? null : (2 * precision * recall) / (precision + recall);
    perLabel[label] = { expected, routed, correct: tp, precision, recall, f1 };
  }
  const correct = rows.filter((r) => r.expected === r.got).length;
  return { total: rows.length, correct, accuracy: rows.length === 0 ? null : correct / rows.length, labels, confusion, perLabel };
}

/** A ratio as a percentage with one decimal, or `n/a`. */
export function pct(value) {
  return value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

/** The confusion matrix as text: one row per expected label, one column per label the agent loaded. */
export function confusionTable(m) {
  const width = Math.max(8, ...m.labels.map((l) => l.length)) + 2;
  const cell = (s) => String(s).padStart(width);
  const head = `${"expected \\ got".padEnd(width + 6)}${m.labels.map(cell).join("")}`;
  const lines = m.labels.map((e) => `${e.padEnd(width + 6)}${m.labels.map((g) => cell(m.confusion[e][g] || ".")).join("")}`);
  return [head, ...lines].join("\n");
}
