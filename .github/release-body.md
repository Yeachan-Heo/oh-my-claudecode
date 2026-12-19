# oh-my-claudecode v5.18.0: omc tasks starts,, list the workspace, gateway account pool

## Release Notes

Release with **7 new features** across **7 merged PRs**.

### Highlights

- **feat(task-list): omc tasks starts, removes, exports and imports the main list** (#5629)
- **feat(session-start): list the workspace layout in the start context behind a switch** (#5626)
- **feat(provider): gateway account pool behind accountPool.enabled** (#5637)
- **feat(handoff): inject a requested handoff file once after clear** (#5631)
- **feat(subagent-tracker): save the full subagent report and add the agent_result tool** (#5630)

### New Features

- **feat(task-list): omc tasks starts, removes, exports and imports the main list** (#5629)
- **feat(session-start): list the workspace layout in the start context behind a switch** (#5626)
- **feat(provider): gateway account pool behind accountPool.enabled** (#5637)
- **feat(handoff): inject a requested handoff file once after clear** (#5631)
- **feat(subagent-tracker): save the full subagent report and add the agent_result tool** (#5630)
- **feat(session-start): remind of the project plan on startup and clear (opt-in)** (#5625)
- **feat: opt-in guard against writes to generated files** (#5607)

### Stats

- **7 PRs merged** | **7 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.18.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.17.0...v5.18.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
