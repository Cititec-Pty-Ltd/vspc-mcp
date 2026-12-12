# Cititec notes for Claude

Cititec's own MCP server: written by Cititec, no upstream to sync with. Changes go straight to `main` by PR.

## Notes for this server

Two host services run this same image on purpose: `vspc-drs` and `vspc-drs2` each talk to a separate VSPC console. Do not merge them or treat one as a duplicate.

## How Cititec runs it

- Built by `cititec-release.yml` into a container image on GHCR. Host service name(s): `vspc-drs, vspc-drs2`.
- On the Cititec MCP host each technician connection starts a fresh container over **stdio** (`MCP_TRANSPORT=stdio`, `AUTH_MODE=env`), with the service's API keys from an env file on the host. Cititec does not use the HTTP transport.
- The host decides which tools anyone sees, from its per-service allowlists, and every write is an approval-gated proposal unless the host lists it as a confirm tool. A tool added here does nothing until it is added there.

## Where the rest of the knowledge lives

How Cititec runs, releases and allows the MCP servers is kept in the **private** `Cititec-Pty-Ltd/Cititec` repository, not here:

- `claude/mcp-host/README.md`: the MCP host runbook. How each connection starts a container, the per-service tool allowlists (`read_tools`, `write_tools`, admin and confirm tiers), approval-gated writes, adding a server, Wyre updates, and what to do after every release.
- `claude/mcp-host/STATUS.md`: what version of each server runs on the host, what is in progress (including PRs to upstream) and what is still to do. **Every PR that changes an MCP server also updates STATUS.md**, in a PR to that repository.
- `claude/skills/cititec-mcp-servers/`: the organisation skill that tells Claude which tool answers which question.

If you cannot read that repository, ask the person rather than guessing at host details.

## Build and test

```bash
npm ci
npm run lint            # tsc --noEmit
npm run build
npm test               # vitest run
```

## Pull requests

- **Codex reviews every PR.** Before a PR is merged, check that the Codex review on its current head commit has finished with no unresolved findings, and that CI is green. Fix real findings; do not merge around them.
- Never rebase or force-push `main` (the **Protect main** ruleset blocks it). Bring changes in by merge.
- After a merge, `cititec-release.yml` tags a version and pushes `ghcr.io/cititec-pty-ltd/vspc-mcp`. The host does **not** pick it up by itself: it runs images pinned by digest, and a new tool stays hidden until it is added to the service's allowlist. Say so in the PR, and do the "After a release" steps in the runbook (or ask the person to).
- **This repository is public.** Keep commits, tests, PR text and comments free of client names, hostnames, user names, organisation or computer IDs and other internal details. Use made-up example values.
