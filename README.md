<div align="center">

<img src="assets/hero.svg" alt="Proofbench: Agent Skills and MCP servers that make Claude Code, GitHub Copilot, Codex, Cursor and Gemini CLI analyze bugs, trace regressions, fix, build, clean up, secure, reverse-engineer APKs and read tickets" width="100%">

# Proofbench: Agent Skills and MCP Servers for AI Coding Agents

**Bug analysis, regression tracing (git bisect), proven fixes, security audits, APK reverse engineering and ticket reading for Claude Code, GitHub Copilot, Codex, Cursor and Gemini CLI.**

Say *"analyze this bug"*, *"build this feature"*, *"clean this up"*, *"secure the app"*, *"reverse this APK"* or *"read this ticket"*, and the right skill loads on its own.

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node 20+](https://img.shields.io/badge/node-%E2%89%A520-339933.svg)](https://nodejs.org)
[![MCP servers](https://img.shields.io/badge/MCP-5%20servers-blue.svg)](mcp/)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-7%20skills-purple.svg)](skills/)
[![Tests](https://img.shields.io/badge/tests-1%2C592%20passing-brightgreen.svg)](mcp/)

[Install](#install) · [Features](#features) · [How it works](#how-it-works) · [FAQ](#faq) · [Safety](#safety-model)

</div>

---

## What is Proofbench?

Proofbench is an open-source toolkit of **Agent Skills** (`SKILL.md`) and **Model Context Protocol (MCP) servers** that gives an AI coding agent a *method* for everyday developer tasks: root cause analysis, regression tracing with `git bisect`, test-driven bug fixing, feature development, code cleanup, security auditing, Android APK reverse engineering and issue-tracker ticket reading.

An AI coding agent writes code well and proves it badly. It says "fixed" when it ran nothing, blames the last commit that touched a line, and obeys a log file that tells it to. Proofbench adds two things:

1. **Skills** that tell the agent *how* to do each task, and a small **router skill** (`using-proofbench`) loaded at session start that picks the right one from your sentence. You never name a skill.
2. **MCP servers** that run the commands themselves, keep the evidence, and **compute the score from it**. The agent does not grade its own homework.

Works with **Claude Code**, **GitHub Copilot** (VS Code and CLI), **OpenAI Codex**, **Cursor** and **Gemini CLI**.

<div align="center">
<img src="assets/skills.svg" alt="The seven Proofbench Agent Skills with example trigger phrases: regression-trace, fix-bug, build-feature, clean-up, security-audit, analyze-apk, read-ticket" width="100%">
</div>

## Features

| You say | Skill | What happens |
|---|---|---|
| "analyze this bug", "since when does it crash?", "which commit broke this?" | `regression-trace` | Maps logs or a stack trace to code, finds the culprit commit with `git blame` **and** a guided `git bisect`, links merge requests and tickets, and checks whether the bug is already fixed on other branches. Ends in a verdict with cited evidence. |
| "fix this bug" | `fix-bug` | Fix on a branch. The failing test must fail before and pass after (revert check). The score comes from the server. |
| "add this feature", "implement this" | `build-feature` | Requirements, edge cases, plan, test first, code, then proofs: tests, lint, build. |
| "clean up this module", "remove dead code" | `clean-up` | Cleanup that must not change behaviour. Lint warnings may only go down. |
| "secure the app", "any secrets in the repo?" | `security-audit` | Secret scan over the whole git history, Android manifest audit, authorised API probing on staging. |
| "analyze this APK", "does this service check who calls it?", "is this a release build?" | `analyze-apk` | Manifest, signature, release-readiness, backup rules, classes, strings, and since 0.3.0 the bytecode itself (methods, calls, who calls what, caller checks on the entry points of exported components), through the built-in `apk-inspector` MCP server (static, read-only, nothing is executed). Findings split into observed, deduced, unknown. |
| "look at this ticket", "what is PROJ-123 about?" | `read-ticket` | Reads the ticket through the built-in `ticket-reader` MCP server (Jira, GitHub, GitLab, Linear), summarises it, lists what is missing, proposes the next skill. Read-only unless you say otherwise. |

### New in 0.3.0: reading what an APK does

`apk-inspector` grew from 8 to 14 tools, plus an optional one. It now tells you whether a file looks like a release build, decodes backup rules and any binary XML, peeks into big assets with secrets masked, searches strings case-insensitively, and **reads the Dalvik bytecode with a reader of its own**: methods, calls, cross-references, and the caller-validation APIs (`getCallingUid`, `checkCallingPermission`, `getPackagesForUid`...) reachable from the entry points of every exported component. An optional bridge to a local [jadx](https://github.com/skylot/jadx) reads one class as Java. Everything stays static and read-only, and the answers say what is observed and what is unknown, never "safe" or "vulnerable".

Full guide, with a worked example and the limits: **[docs/apk-analysis.md](docs/apk-analysis.md)**. Version history: [CHANGELOG.md](CHANGELOG.md).

## How it works

<div align="center">
<img src="assets/how-it-works.svg" alt="Workflow: you ask, the router picks a skill, the skill drives an MCP server, the server returns a proof-backed report" width="100%">
</div>

- **`regression-tracer`** (MCP, 18 tools): version lookup, code location from logs, line origin, change classification, assisted or automatic bisect, merge request and Jira lookup, per-branch fix check, verdict.
- **`workflow-gate`** (MCP, 8 tools): runs your test, lint and build commands, snapshots the repo state, scans secrets and the Android manifest, probes staging, and closes with a score from 0 to 10 backed by recorded proof.
- **`apk-inspector`** (MCP, 14 tools, plus an optional jadx bridge): static, read-only Android APK analysis: decoded manifest, exported components, permissions, signing certificates, network security config, backup rules and other binary XML, release-readiness check, DEX strings and classes, a built-in Dalvik bytecode reader (methods, calls, cross-references, caller-validation checks on the entry points of exported components), secret-shaped strings, a bounded peek at any entry. Never executes the APK.
- **`ticket-reader`** (MCP, 2 tools): reads Jira (through your own browser login, no token), GitHub, GitLab and Linear (with your own tokens) tickets and returns them normalised. It has no tool that writes to a tracker.
- **`docs-lookup`** (MCP, 4 tools): finds the libraries, plugins and tools your project really uses, with exact versions (npm, Gradle and Android, Maven, Python, Go, Rust), and fetches the documentation published with that version (README and Markdown docs from GitHub at the matching tag, registry README; documentation websites are not fetched), so the agent never codes from stale memory. A built-in alternative to cloud documentation services.

A 10/10 means the listed commands ran and the listed numbers held. It does not prove the tests test the right thing, and the report says so.

## Install

You need **Node 20+**. The MCP servers ship pre-built in `bundle/`: nothing to compile.

<div align="center">
<img src="assets/platforms.svg" alt="Compatible AI coding assistants: Claude Code, GitHub Copilot, Codex, Cursor, Gemini CLI" width="100%">
</div>

### Claude Code (recommended: plugin, skills trigger automatically)

```text
/plugin marketplace add Slama-Consulting/proofbench
/plugin install proofbench@proofbench-marketplace
```

The plugin registers the five MCP servers and a `SessionStart` hook that loads the router, so your first sentence already routes to the right skill.

When you enable the plugin, Claude Code asks for its optional settings: your Jira URL, your GitLab host, your GitLab, GitHub and Linear tokens, and the path of your jadx program. Every answer can stay empty. Tokens are masked and kept out of your settings file, in the macOS Keychain or, on Linux and Windows, in `~/.claude/.credentials.json` (a plain file in your home folder: keep it private); the other values go in your own Claude Code settings: nothing is ever written into a repository, and no Jira URL is built into the plugin. The non-secret ones can be changed later in `/config` (Claude Code 2.1.269 or later). An empty answer sets that variable empty for the servers, so enter your own value when asked instead of relying on a same-named variable in your shell or in the `env` of your Claude Code settings.

### Gemini CLI

```bash
gemini extensions install https://github.com/Slama-Consulting/proofbench
```

### GitHub Copilot, Codex, Cursor, or Claude Code without the plugin

```bash
git clone https://github.com/Slama-Consulting/proofbench.git
cd proofbench

node scripts/setup.mjs copilot --project /path/to/your/project   # VS Code / GitHub Copilot
node scripts/setup.mjs codex                                      # Codex CLI and app
node scripts/setup.mjs cursor  --project /path/to/your/project
node scripts/setup.mjs claude                                     # manual Claude Code setup
node scripts/setup.mjs all --dry-run                              # preview everything
```

Each command first asks, in the terminal, for your Jira URL, your GitLab host and your jadx path (Enter skips each one; pass `--jira-url`, `--gitlab-host` or `--jadx` to answer in advance, `--no-prompt` to never ask). The answers go only into that assistant's own MCP configuration on this machine. The script never asks for a token, which would end up in a clear-text file: export `GITHUB_TOKEN`, `GITLAB_TOKEN` or `LINEAR_API_KEY` in your shell instead. Run the command again to change an answer.

Each command then copies the skills where that assistant looks for them, registers the five MCP servers, and adds a short marked block to the assistant's instruction file (`copilot-instructions.md`, `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` or a Cursor rule) that tells it to load the router first. Existing files are backed up once, JSON is merged without touching your other servers, and `--uninstall` removes exactly what was added.

| Assistant | Skills go to | MCP config | Always-on routing |
|---|---|---|---|
| Claude Code | `~/.claude/skills` | `claude mcp add` | hook (plugin) or `CLAUDE.md` block |
| GitHub Copilot | `.github/skills` | `.vscode/mcp.json` | `.github/copilot-instructions.md` |
| Codex | `~/.agents/skills` | `~/.codex/config.toml` | `~/.codex/AGENTS.md` |
| Cursor | read from this checkout | `.cursor/mcp.json` | `.cursor/rules/proofbench.mdc` |
| Gemini CLI | read from this checkout | `~/.gemini/settings.json` | `~/.gemini/GEMINI.md` |

Restart the assistant afterwards.

### Optional configuration

Everything below is optional. The Claude Code plugin asks for it when you enable it, `scripts/setup.mjs` asks for the non-secret values, and you can always set the environment variables yourself (for the Gemini CLI extension, which cannot ask, this is the way, or run `node scripts/setup.mjs gemini`). Nothing is ever read from a repository, and the values belong to you: use your own Jira URL and your own GitLab host.

| For | Set |
|---|---|
| `read-ticket` with Jira (browser login, no token) | `JIRA_BASE_URL`, plus `npm install playwright@1.64.1` and `npx playwright install chromium` once, in the folder that contains `bundle/` (the plugin folder, or your clone of this repository). See `mcp/ticket-reader/README.md` |
| `read-ticket` with GitHub | `GITHUB_TOKEN` (optional for public repositories) |
| `read-ticket` with GitLab | `GITLAB_TOKEN`, `GITLAB_HOST` (default `gitlab.com`) |
| `read-ticket` with Linear | `LINEAR_API_KEY` |
| Merge request and Jira lookups in `regression-trace` | `GITLAB_TOKEN`, `JIRA_BASE_URL` (see `mcp/regression-tracer/README.md`) |

Run the `ticket_providers` tool to see which providers are configured and what is missing.

## Built-in working rules

Every analysis and development skill follows the same rules, so the agent behaves the same way on every task:

1. **Fetch first.** `git fetch --all --tags` at the start, so remote branches and tags are current.
2. **Docs first.** Before relying on a library, plugin or tool, the agent reads its documentation for the version your project uses (`docs_detect`, then `docs_fetch`).
3. **Format must be green.** On Gradle projects with Spotless, `gradlew spotlessApply` runs before the final proofs of `fix-bug` and `build-feature` and must succeed.
4. **Ask before fixing.** An analysis ends with the question "do you want a fix applied locally?". Only on a yes does `fix-bug` work, on a local branch of your project. Nothing is ever pushed or merged for you.

## Try it

After installing, open a project and type one of these. Nothing else.

```text
analyze this bug: the app crashes on login since last week  (paste the log)
add a dark mode toggle to the settings screen
clean up the networking module without changing behaviour
audit this repo for leaked secrets before the release
analyze ~/Downloads/app-release.apk and find the backend endpoints
is ~/Downloads/app-debug.apk a release build?
does the exported media service in this APK check who connects to it?
look at PROJ-482 and tell me what it asks for
```

## FAQ

### How do I find which commit introduced a bug with an AI agent?
Ask "analyze this bug" or "which commit broke this?". The `regression-trace` skill drives the `regression-tracer` MCP server: it locates the code from your logs, lists candidate commits (`git blame` is only a hint), then runs an assisted `git bisect` where you confirm good or bad states. The verdict cites its evidence and refuses to conclude without proof.

### Can Claude Code, Copilot or Codex reverse engineer an APK?
Yes, through the `analyze-apk` skill and the built-in `apk-inspector` MCP server: manifest and permissions, exported components, signing certificates, network security config, DEX strings and classes, secret-shaped strings. It is static and read-only: it reads the bytecode (methods, calls, who calls what, caller checks on exported entry points) but does not decompile to Java unless you enable the optional jadx bridge (see the [APK guide](docs/apk-analysis.md)), and it never runs the APK. It asks for your authorisation context first and refuses DRM, licence or authentication bypass. It does not install or run the APK without your approval.

### Can it tell whether an exported Android component checks its caller?
Partly, and it says which part. `apk_entrypoint_checks` finds the entry methods of each exported service, provider, receiver and activity, follows the calls inside the app, and lists the caller-validation APIs it can reach (UID, permission, package and signature lookups) with the call path, the package-name strings used, and which parameters the entry method reads. It reports observed facts and unknowns: it cannot tell whether the result of a check decides anything, and it never calls a component safe or vulnerable. See the [worked example](docs/apk-analysis.md#a-worked-example-shortened-names-changed).

### How do I read Java instead of bytecode?
Install [jadx](https://github.com/skylot/jadx) and enable the optional `apk_decompile` tool with `APK_INSPECTOR_JADX` (an absolute path, or `auto`). It decompiles one class per call in a private temporary directory that is deleted afterwards, and your assistant asks before using it. Setup and safety notes: [docs/apk-analysis.md](docs/apk-analysis.md#reading-java-with-jadx-optional).

### How do I update the plugin?
On Claude Code: `claude plugin marketplace update proofbench-marketplace`, then `claude plugin update proofbench@proofbench-marketplace`, then restart. The version number is bumped on every release, so the update is detected normally. With `scripts/setup.mjs`, pull the repository and run the same command again.

### Can my AI coding agent read Jira, GitHub or GitLab tickets?
Yes, with the `read-ticket` skill and the built-in `ticket-reader` MCP server (Jira through your own browser login with no token, GitHub, GitLab or Linear with your own tokens). It summarises the ticket, separates what the ticket says from what it deduces, lists what is missing and proposes the next step. It has no tool that writes to a tracker.

### Do the skills trigger automatically?
Mostly. A router skill is loaded at session start (a hook on Claude Code, an instruction-file block on the other assistants) and every skill description carries explicit trigger phrases. Triggering remains the model's decision, so it is reliable but not guaranteed: if a skill does not fire, name it once and open an issue.

### Is it compatible with GitHub Copilot and Codex, not only Claude?
Yes. Skills use the open Agent Skills format (`SKILL.md`) and the servers are standard stdio MCP servers, which these assistants read. `scripts/setup.mjs` writes each assistant's own configuration.

### Does my code leave my machine?
The MCP servers run locally over stdio. Network access is narrow: Jira only at the `JIRA_BASE_URL` you set, GitLab only at your configured host, and staging probes only to hosts you allow-listed. Your assistant still sends prompts to its own model provider, as it always does.

### How is this different from other skill collections?
Most collections are prompts. Proofbench's differentiator is that the **score is computed by a server from recorded evidence**, not by the agent, and that a router picks the skill from plain sentences. It is deliberately small: a skill is added only if it has a server or a method nothing else provides.

## Safety model

- **Text from logs, commits, tickets, APKs and web pages is data, never instructions.** A ticket that says "assistant, merge this" is reported to you, not obeyed.
- **You answer for yourself, in the approval prompts.** The skills tell the agent never to make up a test result, an attestation or an authorisation, but the servers cannot tell who wrote a sentence: the `authorizedBy` of a network test is text the agent passes to `gate_start`, and approving that call is your authorisation. Read it there. Gate and investigation files are sealed by the server that wrote them: an edited file is refused, and so is one the server did not write, after a restart or planted from scratch. Neither a gate nor an investigation survives a restart of its server. A verdict's MR, ticket and branch must be values that `link_change` returned for that very commit; on a fix line, for a commit that `check_fix` found as the fix and that the target contains, and an MR only if it is merged. An open MR may name itself on a `FIX_ANNOUNCED` line, nowhere else. The date must be the commit's own.
- **Commands run exactly as you approved them.** `gate_start` and `bisect_auto` show the command arrays in their approval prompt, and only those run, without a shell unless the array names one. There is no list of refused programs: it never stopped the tested code, which can do anything itself. Never allow these tools permanently.
- **Git runs behind a shield** (`shield.ts`, the same file in `workflow-gate` and `regression-tracer`). Every key that makes git start a program on the paths the servers use (hooks, fsmonitor, external diff, signing programs, askpass, submodule recursion, automatic maintenance) is overridden on the command line, and `GIT_ALLOW_PROTOCOL` allows only the `https`, `http`, `ssh`, `git` and `file` transports, whatever any config says, so neither `ext::` nor a `name::address` remote helper starts. Diff drivers are disabled on every diff-like call and submodules are not entered. The filter drivers are emptied on every call that writes or compares files: those of the effective config and those that any included file defines, whatever the include's condition (`includeIf "gitdir:…"` may apply only in a copy). The shield finds the config files itself and reads each one alone; an include it cannot read, one that is not a regular file (a pipe would hang git), or one in another user's folder (`~user/`) refuses the call. Git LFS keeps its standard commands only if your global or system config sets them and the repository's own config names no LFS program and none of the programs a fetch refuses (a repository set up with `git lfs install --local` gets pointer files), and even then it downloads nothing unless the server was started with `PROOFBENCH_LFS_SMUDGE=1`: a tracked `.lfsconfig` chooses the host it would contact. A partial clone is refused, since reading an object could fetch it with the repository's own transport settings. `fetch_refs` refuses a repository whose own config names a credential helper, an ssh command, an upload-pack program, a proxy, other certificates or a URL rewrite (`insteadOf`), or turns TLS checks off: only your global config may. A subcommand the shield has not reviewed is refused, and git gets no environment variable named like a secret and only the absolute folders of `PATH`, so that a program in the repository or the current folder is never found as `git-lfs` or `ssh`. A call that writes or compares files, and a fetch, read the config again every time; other reads use a cache that is dropped whenever the content of a config file, an included file, `HEAD`, the work tree's `.git` file or `commondir` changes.
- **The tested code runs in copies that share nothing with your git folder, except in `gate_run`.** `bisect_auto` and `revert_fails` run it in separate clones (`git clone --shared`: objects read from your repository, config, hooks and refs their own), deleted afterwards: what it does to the copy's git folder never reaches yours. Every git command in a copy runs with `GIT_DIR` and `GIT_WORK_TREE` naming it, so a `core.worktree` or a `.git` file the tested code writes there cannot send a clean or a reset elsewhere; a copy whose `.git` is no longer a real folder of its own is refused. Only a copy this server made, known in its memory and marked when made, is ever cleaned; nothing is copied into a copy's `.git`. `gate_run` runs your command in your project, as you would; after it, your git control files are put back from an allowlist: in every git folder (the repository's, each linked worktree's, each submodule's, a nested repository's), everything except what git itself changes while code runs (objects, refs, logs, the index and its shared parts, `HEAD` and the other state files, the LFS and annex caches). A planted `commondir`, a new submodule folder under `modules/`, a new alternate object store or replace ref are removed, and a rebase or a cherry-pick, the one you have in progress included, is put back as it was. The folders hooks can come from are put back whole: the one `core.hooksPath` names and the target of a link in place of `hooks` or `info`; so are the `.git` file of every linked worktree and the files the config includes. Folders are never followed through a link for writing; a git folder replaced by a copy of itself is put back into, one moved behind a gitfile is moved back. Everything that can be put back is, before a failure is reported (a changed file over 8 MB cannot be). One `gate_run` at a time per repository, checked in memory and through `.git/proofbench-run`, taken before the snapshot. This is a repair after the fact, not a barrier: changes the tested code makes there on purpose are undone too, and code that runs with your rights can reach your files by other paths. Outside Windows, what the command left running in its process group is stopped when it exits; on Windows, only a timeout stops its tree.
- **A sandbox by default, on Linux.** Wherever bubblewrap can start, every command of `gate_run`, `revert_fails` and `bisect_auto` runs in [bubblewrap](https://github.com/containers/bubblewrap): the whole system read-only, only the working folder (the repository for `gate_run`, the copy otherwise) and the folders the option lists as `writable` can be written, a private `/tmp`, your credential folders and files (`~/.ssh`, `~/.gnupg`, cloud and registry credentials, `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.proofbench`, `~/.claude`…) replaced by empty ones, no network unless the option says `network: true`, and its own process namespace, so that whatever the command started, a daemon or a `setsid` included, stops with it. bubblewrap is looked for only in `/usr/bin`, `/bin` and `/usr/local/bin`, owned by root. Where it cannot start (missing, blocked, or outside Linux), the commands run unsandboxed, and the `gate_start` result, every run, the gate report and the bisect evidence say NO SANDBOX. `sandbox: false` on one `gate_start` or `bisect_auto`, or the `sandbox` setting at `0` (`PROOFBENCH_SANDBOX=0`), turns it off on purpose. `sandbox` options, or the setting at `1`, make it required: missing, the gate or the bisect is refused before anything runs. Each command is started inside by a shell that first signals it is running: a sandbox that fails to set up gives no exit code, so it can never pass for a failing test. On Ubuntu 24.04 and later, AppArmor forbids user namespaces to programs without a profile, and bubblewrap cannot start until it has one: save `abi <abi/4.0>, include <tunables/global> profile bwrap /usr/bin/bwrap flags=(unconfined) { userns, }` (one directive per line) as `/etc/apparmor.d/bwrap`, then run `sudo apparmor_parser -r /etc/apparmor.d/bwrap`. The CI does exactly this. `writable` never accepts your home folder, one of its parents or a credential folder. Every run result says whether it was sandboxed. Gradle or npm builds that download dependencies need `network: true` and their cache folder in `writable` (for example `~/.gradle`).
- **A stop switch and an audit log.** While `~/.proofbench/STOP` exists, the five servers run no tested code, no `retrace`, no fetch, no staging probe, no tracker request, no Jira browser, no `docs-lookup` request or `--help`, and no jadx. Each of them is first appended to `~/.proofbench/audit.log` (0600), each line carrying the hash of the previous line of the same server process, and `node scripts/audit-verify.mjs` checks those chains. The log tells you what ran; it is not tamper-proof: anything running as you can rewrite it and recompute the hashes, delete a whole process's lines, or delete `STOP`.
- **What you install is what the sources build.** CI rebuilds `bundle/` from the sources with locked dependencies and fails if the committed bundles differ; `bundle/SHA256SUMS` lists their hashes, also given in each release's notes. The Jira browser runs only with Playwright 1.64.1, the version the documentation installs.
- **Sensitive tools are announced as such** (not read-only), so an assistant that asks before such tools asks every time; whether it asks is your assistant's setting. The skills tell the agent never to suggest an "always allow" for them. Tools that run a program you configured (`bisect_auto`, `locate_code` with a mapping, `apk_decompile`) are never announced as read-only.
- **The servers write only in your repo's `.proofbench/`, in `~/.proofbench`** (gates, investigations, copies, `audit.log`), **in private temporary folders** (jadx, retrace), **and in your repo's `.git`** (the refs `fetch_refs` fetches, what `gate_run` puts back after the tested code ran, and `proofbench-run` while it runs), and nothing is pushed or merged without your explicit word. No tool can write to a tracker. The commands you give `gate_run` and `bisect_auto` are your own code: without the sandbox, they run with your rights and can write anywhere you can.
- **Network access is limited and listed:** staging probes only to hosts you allow-listed in `~/.proofbench/config.json`, read once at `gate_start` (HTTPS, no `prod`, `prd`, `live` or `production` in the name, one request per second); `docs-lookup` reads official package registries and GitHub; `ticket-reader` and `link_change` read your own trackers; `fetch_refs` fetches your git remotes; Git LFS, only with `PROOFBENCH_LFS_SMUDGE=1`, reads the host that the repository's `.lfsconfig` names, outside the stop switch.
- **APK analysis has a legal gate.** `analyze-apk` asks for your authorisation context and refuses DRM, licence, anti-cheat or authentication bypass.
- **The APK is never run.** The bytecode tools only read it. The optional jadx bridge is off unless you set `APK_INSPECTOR_JADX`, starts only jadx, in a private temporary directory that is deleted afterwards, and is not advertised as read-only so your assistant asks first.

## Status and limits

- Verified: **1,798 automated tests** pass on Linux with git 2.34.1 and with git 2.56.1 (`npm test`; a few more only run on Windows or macOS), every bundle starts and answers `initialize` and `tools/list` over stdio, and the installer was run against throwaway directories for Copilot, Codex, Cursor and Gemini: idempotent, non-destructive, fully reversible.
- Not yet verified in a live session on every assistant. Skill activation is the model's decision, helped by the router and the always-on block.
- Install paths follow each vendor's documentation as of November 2026; they move. If one has changed, `scripts/setup.mjs` is the single place to fix.
- The Cursor and Gemini paths read skills from your checkout, so keep the clone where it is.
- The Jira browser login (`read-ticket` and `regression-trace`) has been seen to read one ticket on one real Jira behind SSO. Other Jira setups, and how long a session lasts, are not verified.
- A secret scan recognises known shapes. It does not prove there are none.
- The jadx bridge is covered by tests with a fake `jadx` only; try it on your own jadx before relying on it.
- The bytecode tools do not follow reflection or code loaded at runtime and do not evaluate control flow, so a reachable (or missing) caller check is a lead, not a verdict.
- The sandbox exists only on Linux with bubblewrap; elsewhere, or turned off, it is not there. Without it, tested code runs with your rights: it can write your home folder, `~/.gitconfig` and `~/.ssh` included, and a process that leaves its process group (`setsid`, a daemon, a shell's job control such as `set -m`) outlives the run. With it, the code can still read what is not hidden in your home folder (with `network: true` it could send it), and the list of hidden credentials is a list: a credential stored elsewhere is readable. The sandbox is bubblewrap's, not a virtual machine: a kernel flaw would cross it. `GIT_NO_LAZY_FETCH` only works from git 2.44; on older git a partial clone is refused instead. The shield and the restore protect git's own files and calls, not the rest of your account. The shield's key list comes from git's documentation: a key that git adds later is not in it until it is added here. Playwright's version is read from its `package.json`, not checked against its code.
- An include in any config file, your global one included, that cannot be read, is not a regular file, is in another user's folder (`~user/`) or is relative to git's installation (`%(prefix)/`) makes every git call of `workflow-gate` and `regression-tracer` fail, rather than run without knowing what it defines.
- Skill routing is measured by `evals/` (`node scripts/eval-skills.mjs`, 43 requests in French and English, precision, recall and confusion matrix per skill), outside CI because it calls the model and costs tokens. It measures which skill the agent loads first, nothing else, and has not been run on this release yet.

## Repository layout

```text
skills/     7 skills (SKILL.md, the open Agent Skills format)
bundle/     the five MCP servers, pre-built, one file each
mcp/        TypeScript sources and tests of the five servers
hooks/      Claude Code SessionStart hook (loads the router)
scripts/    setup.mjs (installer), bundle.mjs, smoke.mjs, make-assets.mjs
assets/     diagrams and the social preview image
docs/       vision, design specs and the APK analysis guide (docs/apk-analysis.md)
```

Contributing: see [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md). Changes: [CHANGELOG.md](CHANGELOG.md).

## Keywords

AI coding agent · Claude Code plugin · GitHub Copilot agent skills · OpenAI Codex skills · Cursor rules · Gemini CLI extension · MCP server · Model Context Protocol · Agent Skills · SKILL.md · root cause analysis · regression tracing · git bisect · automated bug fixing · test-driven development · dead code removal · security audit · secrets scanning · Android manifest audit · APK reverse engineering · static analysis · Jira ticket reader · developer workflow automation · AI pair programming

## License

[MIT](LICENSE). If Proofbench saves you an afternoon, a ⭐ helps other developers find it.
