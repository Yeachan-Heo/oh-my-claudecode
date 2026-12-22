# oh-my-claudecode v5.29.1: standalone SessionStart fix, whats-new decision ledger and opt-in Hindsight memory tools

## Release Notes

Release with **2 new features** and **1 bug fix** across **2 merged PRs**.

### New Features

- **feat(whats-new): add omc whats-new decision ledger and opt-in session notice** (#5806)
- **feat(tools): add the opt-in Hindsight memory tools** (#5818)

### Bug Fixes

- **fix(installer): SessionStart hook crashed on standalone installs/updates because scripts/lib/beads-detect.mjs was not copied to ~/.claude/hooks/lib (installer manifest fix)**

### Stats

- **2 PRs merged** | **2 new features** | **1 bug fix** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.29.1
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.29.0...v5.29.1

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski
