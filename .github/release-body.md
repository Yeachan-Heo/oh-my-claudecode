# oh-my-claudecode v5.19.0: bind reviewer verdicts, account command for, the task list

## Release Notes

Release with **6 new features** across **6 merged PRs**.

### Highlights

- **feat(ultragoal): bind reviewer verdicts to the committed tree for the strict final gate** (#5632)
- **feat(provider): account command for listing, session pins, resets and terminal-only add and remove** (#5640)
- **feat(task-list): the task list tool answers with the list as it stands** (#5643)
- **feat(task-list): remind a Stop with open tasks behind OMC_TASK_LIST_STOP** (#5650)
- **feat(task-list): native start notice names the host task tool; SessionStart records the session model** (#5628)

### New Features

- **feat(ultragoal): bind reviewer verdicts to the committed tree for the strict final gate** (#5632)
- **feat(provider): account command for listing, session pins, resets and terminal-only add and remove** (#5640)
- **feat(task-list): the task list tool answers with the list as it stands** (#5643)
- **feat(task-list): remind a Stop with open tasks behind OMC_TASK_LIST_STOP** (#5650)
- **feat(task-list): native start notice names the host task tool; SessionStart records the session model** (#5628)
- **feat(hooks): add role Bash guard with read-only and verify profiles** (#5619)

### Stats

- **6 PRs merged** | **6 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.19.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.18.0...v5.19.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
