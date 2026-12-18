# oh-my-claudecode v5.15.0: checkpoint stage replaces, read the agent

## Release Notes

Release with **2 new features**, **1 other change** across **3 merged PRs**.

### Highlights

- **feat(jev): checkpoint stage replaces the summary when the text alone is over the threshold** (#5608)
- **feat(task-list): read the agent task list and native tasks in compact, resume and PreToolUse** (#5574)

### New Features

- **feat(jev): checkpoint stage replaces the summary when the text alone is over the threshold** (#5608)
- **feat(task-list): read the agent task list and native tasks in compact, resume and PreToolUse** (#5574)

### Other Changes

- **Read team task claim lease length from OMC_TEAM_TASK_LEASE_MS** (#5609)

### Stats

- **3 PRs merged** | **2 new features** | **0 bug fixes** | **0 security/hardening improvements** | **1 other change**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.15.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.14.0...v5.15.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski
