# oh-my-claudecode v5.23.0: block plan-mode turns, account session launcher, the user edits

## Release Notes

Release with **6 new features**, **2 bug fixes** across **8 merged PRs**.

### Highlights

- **feat(hooks): block plan-mode turns that end without a question or a plan** (#5624)
- **feat(provider): account session launcher through the local gateway** (#5638)
- **feat(task-list): the user edits the main task list with omc tasks, and the agent is told of the edit once** (#5656)
- **feat(skills): add explicit-only goal-draft skill and omc goal check** (#5682)
- **feat: add opt-in background-job gate, agent_yield results and ACP client** (#5691)

### New Features

- **feat(hooks): block plan-mode turns that end without a question or a plan** (#5624)
- **feat(provider): account session launcher through the local gateway** (#5638)
- **feat(task-list): the user edits the main task list with omc tasks, and the agent is told of the edit once** (#5656)
- **feat(skills): add explicit-only goal-draft skill and omc goal check** (#5682)
- **feat: add opt-in background-job gate, agent_yield results and ACP client** (#5691)
- **feat: add scripted cron jobs, plan inventory and human-ask graph nodes behind switches** (#5692)

### Bug Fixes

- **fix(jev): close shared-state and budget gaps in the compaction module** (#5710)
- **fix(jev): clamp local server probabilities to 0-1** (#5723)

### Stats

- **8 PRs merged** | **6 new features** | **2 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.23.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.22.0...v5.23.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
