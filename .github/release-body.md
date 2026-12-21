# oh-my-claudecode v5.28.0: root search guard, SSH and LSP clients, voice runner and SQLite worker

## Release Notes

Release with **10 new features**, **3 bug fixes** and **1 documentation update** across **14 merged PRs**.

### New Features

- **feat(skills): add manual bot-webhook-ui skill** (#5789)
- **feat(hooks): add opt-in root search guard for Grep, Glob and Bash** (#5763)
- **feat(lsp): add shared LSP daemon wire protocol, server and client connection** (#5765)
- **feat(tools): add the opt-in github_view tool with a per-credential view cache** (#5771)
- **feat(sandbox): add the local_worktree provider with snapshot, fork, destroy, release and list** (#5780)
- **feat(cli): add omc ssh add, list and remove** (#5796)
- **feat(voice): add text-to-speech engine runner** (#5811)
- **feat(team): refuse recovery spawns of a changed worker binary with worker_binary_attestation_failed** (#5760)
- **feat: add opt-in subagent questions, MCP payload filter, live mission board and desktop tools** (#5805)
- **feat(tools): add the SQLite worker task with node:sqlite and better-sqlite3 engines** (#5809)

### Bug Fixes

- **fix(jev): make the failure-series signature specific for `Exit code N` errors** (#5739)
- **jev-state-mask: mask the -p password of docker/podman/helm/oc login** (#5740)
- **fix(cache-occupancy): bound the life of foreign occupancy records (DRAFT, question to the maintainer)** (#5738)

### Documentation

- **docs(jev): measured recommended value for OMC_JEV_COMPACT_MAX_PARALLEL** (#5352)

### Stats

- **14 PRs merged** | **10 new features** | **3 bug fixes** | **0 security/hardening improvements** | **1 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.28.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.27.0...v5.28.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski
