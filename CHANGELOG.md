# Changelog

## 0.5.1 - 2026-12-13

- Docs: the `regression-tracer` README no longer says both that investigations are unprotected and that they are sealed; it says what the seal covers and what it does not (a file planted or edited while the server was stopped is accepted, marked). The README safety model no longer claims that an edited proof is always refused, and lists the writes into `.git`.
- `regression-tracer`: the GitLab host given in the plugin settings or to `setup.mjs` now reaches it (`GITLAB_HOST`), as it already reached `ticket-reader`: a self-hosted GitLab remote is recognised and the token goes to that host only. `gitlabHost` in `~/.proofbench/config.json` still takes precedence. In 0.5.0 the answer only configured `ticket-reader`.
- `ticket-reader`, `regression-tracer`: the age of a Jira login is the date written in the profile's marker at login, not the marker file's date: a `touch` no longer extends a session, and a marker without a date counts as expired. Anything that can write in your home folder can still forge that date: the limit guards against forgotten sessions, not against a hostile local program.
- `regression-tracer`: the set of emptied git filter drivers is read again when the content of any config file changes, including files reached through `include.path` and `includeIf`. In 0.5.0 the cache looked only at the size and date of the main config files, so a filter planted in an included file ran on the next checkout.
- `regression-tracer`: putting back the repository's `config`, `hooks/` and `info/attributes` after `bisect_auto` no longer follows links. In 0.5.0, tested code that replaced `.git/hooks` or `.git/config` with a link made the restore empty the linked folder or overwrite the linked file. Every entry is now read with `lstat`, and a link is removed and replaced, never followed.
- `regression-tracer`: a verdict's MR, ticket and branch are accepted only as whole values from the fields that `link_change` and `check_fix` recorded (MR number, source branch, ticket key), never from an attestation or any free text, and a candidate date must equal the commit's date exactly. In 0.5.0 a substring of any cited evidence was enough: an MR written in an attestation, or `"1"` inside another number, passed, and text after a valid date was printed.
- `workflow-gate`, `regression-tracer`: the program behind `env` is found as `env` reads its options (`-u`, `-C`, `-P` and their long forms take a value, `--` ends them), and `env -S`/`--split-string` is refused. In 0.5.0, `env -u X bash -c …` and `env -S "bash -c …"` slipped past the shell check. This check stops a mistake, not a hostile command: interpreters such as `python3 -c` still pass, and the approval prompt stays the real control.

## 0.5.0 - 2026-12-13

- `workflow-gate`: gate files are sealed. The server keeps the SHA-256 of each gate file it writes, in memory, and refuses to run, report or score a gate whose file changed or that it did not open: an agent can no longer swap a command or forge a proof by editing `~/.proofbench/gates`. A gate does not survive a server restart. The gates folder is 0700 and its files 0600 outside Windows. Earlier gates still appear in `recentGates`.
- `regression-tracer`: investigation files are sealed the same way. A file edited while the server runs is refused. A file the server did not write (after a restart, or from another process) is reloaded and marked, and the report names the evidence that was on disk unprotected. The folder is 0700 and its files 0600 outside Windows.
- `regression-tracer`: `bisect_auto` refuses a budget above 6 hours and a shell at the head of the command, also behind `env`. The repository's `config`, `hooks/` and `info/attributes`, shared with the copy, are put back if the tested code changed them, and the result lists them in `gitControlRestored`. Git filter drivers are emptied on every git command that writes or compares files (Git LFS excepted), so creating a copy or checking out a commit no longer runs a filter configured in the repository.
- `workflow-gate`: the staging hosts are read once, at `gate_start` when `authorizedBy` is given, listed in its result and sealed with the gate: editing `config.json` afterwards no longer adds a host. A host with a `prd`, `live` or `production` label is refused, like one containing `prod`. Outside Windows, a `config.json` writable by other users is refused.
- `regression-tracer`: `retrace` runs without the server's tokens and git settings in its environment, and `locate_code` is no longer announced as read-only, since it can run the program named in `config.json`: an assistant that approves read-only tools automatically now asks.
- `workflow-gate`: a command headed by `dash`, `zsh`, `ksh`, `fish`, `csh`, `busybox` and other shells is refused like `bash` and `sh`, also behind `env`. `revert_fails` creates and resets its copy with the repository's filter drivers emptied, as `status` already did.
- `ticket-reader`, `regression-tracer`: the Jira browser profile is set to 0700 at every use, and a login older than `JIRA_SESSION_MAX_HOURS` (24 h by default, 30 days at most) is deleted instead of reused: the window asks for a new login. The age counts from the login in the window, recorded in the profile.
- `regression-tracer`: `submit_verdict` refuses an MR, a ticket or a branch that none of the evidence cited by its line contains (`METADATA_NOT_IN_EVIDENCE`), and a candidate date that is neither the author nor the committer date of its commit (`DATE_NOT_COMMIT_DATE`): the report no longer prints metadata the model made up.
- `docs-lookup`: when the requested version does not exist, every chunk and source served for the latest version says `latest_not_requested` instead of `exact`, and `queryMatched: false` says when nothing matched the query and only the start of the documentation is returned.
- `workflow-gate`: the report quotes the authorization as text given by the agent at `gate_start`, not as a fact.
- Docs: the safety model says what the servers write and which hosts they reach, that announcing a tool as sensitive leaves the asking to the assistant, and that `docs-lookup` serves GitHub and registry documentation, not documentation websites. `SECURITY.md` covers all five servers, the hook and `bundle/`.
- `workflow-gate`: a test file that was new (untracked) at the before-proof and changed afterwards caps the score at 9; it used to count as a mere "test added". A step that failed before it passed is listed in the warnings. The `fix-bug` skill ignores a tracer report that git tracks.
- `apk-inspector`: the tool-list test no longer depends on the developer's `APK_INSPECTOR_JADX`.
- Configuration is asked at install time. The Claude Code plugin declares `userConfig` and Claude Code asks, when the plugin is enabled, for the Jira URL, the GitLab host, the GitLab, GitHub and Linear tokens (masked; kept in the macOS Keychain, or in `~/.claude/.credentials.json` on Linux and Windows) and the jadx path. Every answer is optional and none is built into the plugin or stored in a repository. An empty answer sets that variable empty for the servers, so enter your own value when asked instead of relying on a same-named variable in your shell or in the `env` of your Claude Code settings.
- `scripts/setup.mjs` asks, in a terminal, for the Jira URL, the GitLab host and the jadx path, validates them, and writes them only into the target assistant's own MCP configuration. New options `--jira-url`, `--gitlab-host`, `--jadx` and `--no-prompt`. It never asks for a token. A second run of `setup.mjs claude` replaces the servers, so a changed answer is taken into account.
- `docs-lookup`: an empty `GITHUB_TOKEN` is treated as no token.
- Docs: `ticket-reader` is no longer described as using tokens for Jira; the Playwright install folder is now the one that contains `bundle/`, not `mcp/<server>`; the Jira browser login is described as seen working once on a real Jira; `regression-trace` no longer mentions a Jira token; the 0.4.0 design notes say they predate the browser login.

## 0.4.0 - 2026-11-05

- `ticket-reader`: Jira is now read with a browser login (a Chromium window where you log in yourself, SSO and MFA included), on REST v2, like `regression-tracer`. The token modes are removed: `JIRA_EMAIL`, `JIRA_API_TOKEN` and `JIRA_PAT` are no longer read, and `JIRA_BASE_URL` alone configures Jira. New optional `JIRA_LOGIN_TIMEOUT_S`; `playwright` is an optional dependency.
- `regression-tracer`: the Jira API token path is removed; Jira lookups always use the browser login.

## 0.3.1 - 2026-11-04

- `apk-inspector`: `apk_calls` returns `callConstants`, the integers and strings certainly held by the arguments of each call (for example `PendingIntent` flags, the permission given to `registerReceiver`, `Intent` actions), and `apk_xrefs` shows them in its hits (`[arg3=0x4000000]`). The tracker is conservative: it forgets a value at every write, branch, switch case and exception handler, and gives up on a method it cannot follow.
- `apk-inspector`: `apk_entrypoint_checks` reports `readPermission` and `writePermission` of each component, not only `permission`.
- Docs: new guide `docs/apk-analysis.md`, and README, `mcp/` and `skills/` indexes updated for the new tools.
- `analyze-apk` and the router now list the code-level questions (release build, caller checks, who calls a method) among their trigger phrases.

## 0.3.0 - 2026-11-04

- `apk-inspector`: a built-in Dalvik bytecode reader (no external tool) and four tools on top of it: `apk_methods`, `apk_calls`, `apk_xrefs` and `apk_entrypoint_checks` (caller-validation APIs reachable from the entry points of exported components, reported as observed facts and unknowns).
- `apk-inspector`: optional `apk_decompile` tool, off unless `APK_INSPECTOR_JADX` is set, that reads one class as Java through a locally installed jadx in a private temporary directory.
- `apk-inspector`: `apk_strings` takes `ignoreCase`, and a refused regex now says why (inline flags such as `(?i)` are not supported).
- `apk-inspector`: new `apk_xml` tool decodes any binary XML entry and summarises backup and data-extraction rules.
- `apk-inspector`: new `apk_asset_peek` tool shows the first bytes of an entry (kind, text or hex preview, secrets masked).
- `apk-inspector`: `apk_overview` returns a `releaseReadiness` block (blockers and reviews) so a debug or test build is recognised at once.
- Two tests that only make sense on Windows (or on a case-insensitive filesystem) no longer run elsewhere.

## 0.2.0

- Seven skills with an automatic router (`using-proofbench`): `regression-trace`, `fix-bug`, `build-feature`, `clean-up`, `security-audit`, `analyze-apk`, `read-ticket`.
- Pre-built single-file MCP servers in `bundle/`: no build step to install.
- `scripts/setup.mjs`: installer for Claude Code, GitHub Copilot, Codex, Cursor and Gemini CLI, idempotent and reversible.
- Claude Code plugin and marketplace manifest, `SessionStart` hook, Gemini CLI extension.
- Everything translated to English; workflow, step and verdict identifiers are now English.
- MIT license.

## 0.1.0

- First versions of the `regression-tracer` and `workflow-gate` MCP servers and their skills.
