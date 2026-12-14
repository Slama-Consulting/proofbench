# Skill routing evaluation

`routing.jsonl` is a golden set of user requests, in French and English, each with the Proofbench skill the agent should load first (`expected`), or `none` for a request that is not software development. `notes` says why when a case sits between two skills.

`scripts/eval-skills.mjs` sends each request to `claude -p` with this repository as plugin and records the first skill the agent loads. It measures **routing only**: which skill comes first, not whether the agent then follows it, proves anything, or gets the answer right.

## What a run does

- Each case runs in a fresh empty temporary folder: the agent sees no repository.
- The agent may only call `Skill`. Bash, Edit, Write, NotebookEdit, WebFetch, WebSearch and Agent are refused. At most 3 turns per case.
- The child gets no tracker credential (Jira, GitLab, GitHub, Linear) and no variable named like a secret, except Claude's own sign-in (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, …). Variables of a Claude Code session that runs the script are dropped too.
- Your user settings are not loaded (`--setting-sources project,local`), so your other plugins and hooks do not compete with Proofbench's skills. `--user-settings` loads them, to measure routing in your real setup.
- `using-proofbench`, the router, is skipped: the skill it leads to is what counts. It is recorded only when nothing follows it.
- A case that never reached the model (not signed in, expired login, failed run, timeout with no skill) is reported as `ERR` and left out of the metrics, not counted as `none`.

## Running it

It costs tokens on every run and is not part of CI or `node scripts/test-all.mjs`. `claude` must be signed in on its own (`claude` then `/login` in a terminal): a `claude -p` started from inside a Claude Code desktop session cannot use that session's sign-in.

```bash
node scripts/eval-skills.mjs
```

Options: `--only id,id`, `--limit N`, `--concurrency N` (default 2), `--model <model>`, `--timeout <seconds>` (default 240 per case), `--out results.json`, `--user-settings`.

## Reading the results

- **Accuracy**: cases routed to the expected skill, over the cases measured.
- **Precision** of a skill: of the requests routed to it, how many expected it. Low precision means it catches requests that belong elsewhere.
- **Recall** of a skill: of the requests that expected it, how many reached it. Low recall means its requests go elsewhere, or nowhere.
- **Confusion matrix**: one row per expected skill, one column per skill loaded first. The diagonal is right; a number off the diagonal shows which two skills are confused, and so which descriptions, triggers or router rows to sharpen. A `none` column on a development row means the agent answered without loading any skill.
- `n/a`: nothing to measure (no case expected that skill, or none was routed to it).

The model is not deterministic: the same case can route differently from one run to the next. Run the set more than once, and compare the same cases, before concluding that a change to a skill description helped or hurt. Boundary cases (`boundary-*`) have a defensible second answer, given in `notes`: a miss there is a judgement to read, not necessarily a fault.
