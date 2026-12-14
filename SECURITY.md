# Security policy

## Reporting a vulnerability

Please do **not** open a public issue for a security problem. Use GitHub private vulnerability reporting ("Security" tab, "Report a vulnerability") on this repository.

Include what you found, how to reproduce it, and which component is affected (a skill, one of the five MCP servers `regression-tracer`, `workflow-gate`, `apk-inspector`, `ticket-reader` and `docs-lookup`, the session hook, or the installer `scripts/setup.mjs`). The prebuilt `bundle/` files are in scope too.

## Scope

Of particular interest: prompt injection paths (text from logs, tickets, APKs or commits that makes an agent act), command execution outside the approved commands, a git call that starts a program despite the shield (`src/shield.ts` in `workflow-gate` and `regression-tracer`), a way out of the optional sandbox (`src/sandbox.ts`, bubblewrap) when it is on, writes outside the repository and `~/.proofbench`, leaks of tokens or cookies, a `bundle/` that differs from the build of its sources, and installer changes that damage a user configuration.

To check a release: compare `bundle/SHA256SUMS` with the hashes in its release notes, and `sha256sum -c SHA256SUMS` inside `bundle/`. To check what ran: `node scripts/audit-verify.mjs`.

## Known limits

Gate and investigation files under `~/.proofbench` are sealed in the memory of the server that wrote them (see the server READMEs for what happens after a restart). The other files under `~/.proofbench` are plain files and are not signed: see "Known limits" in `mcp/regression-tracer/README.md` and "Limits" in `mcp/workflow-gate/README.md`.
