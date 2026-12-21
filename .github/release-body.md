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

# oh-my-claudecode v5.29.0: time envelope, local Jev ONNX server, manual skills, codegraph and archive readers

## Release Notes

Release with **5 new features** and **1 bug fix** across **6 merged PRs**.

### New Features

- **feat: add opt-in time envelope and local jev-onnx server** (#5688)
- **feat(skills): add eight manual-only skills and the beads session hint** (#5773)
- **feat(cli): add omc skill-curator command and learned-skill scan** (#5802)
- **feat(tools): add the opt-in codegraph tool** (#5774)
- **feat(tools): add the opt-in archive_read tool for zip archives** (#5819)

### Bug Fixes

- **fix(jev): mask and bound task, error and learner state; fix subagent claim and lock deadline** (#5718)

### Stats

- **6 PRs merged** | **5 new features** | **1 bug fix** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.29.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.28.0...v5.29.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski
