# oh-my-claudecode v5.11.0: keep prohibitions through, show the agent, keep the tail

## Release Notes

Release with **12 new features**, **5 bug fixes** across **18 merged PRs**.

### Highlights

- **feat(jev-compaction): keep prohibitions through the host summary** (#5547)
- **feat(hud): show the agent task list when the transcript has no todos** (#5559)
- **feat(jev): keep the tail of short copies of shell results and errors** (#5581)
- **feat(task-list): open tasks go back into the context after compact and resume** (#5560)
- **feat(memory): add write-quality rules and remember-negative-claim eval** (#5566)

### New Features

- **feat(jev-compaction): keep prohibitions through the host summary** (#5547)
- **feat(hud): show the agent task list when the transcript has no todos** (#5559)
- **feat(jev): keep the tail of short copies of shell results and errors** (#5581)
- **feat(task-list): open tasks go back into the context after compact and resume** (#5560)
- **feat(memory): add write-quality rules and remember-negative-claim eval** (#5566)
- **feat(jev): record calls that repeat a result cut by compaction** (#5564)
- **feat(ask): add per-call --read-only mode for codex, gemini and claude** (#5562)
- **feat(evals): add plugin eval suite for skill triggering** (#5561)
- **feat(jev): keep marked owner blocks word for word behind a switch** (#5546)
- **feat(jev): add error digest to compaction traces (default off)** (#5544)
- **feat(jev): task state for compaction scoring requests behind OMC_JEV_COMPACT_TASK_STATE** (#5542)
- **feat(task-list): save list calls from the PostToolUse verifier under OMC_TASK_LIST** (#5548)

### Bug Fixes

- **fix(prompts): name the task_list tool in the executor and orchestrator prompts** (#5565)
- **fix(project-memory): key project memory by directory outside git** (#5563)
- **fix(tools): resolve symlinks before checking the tool path root** (#5549)
- **fix(jev): keep the work-state registry after compactions that removed calls** (#5545)
- **fix(compaction): keep task_list calls with the task list** (#5543)

### Documentation

- **docs(readme): add Star History rank and trending badges** (#5538)

### Stats

- **18 PRs merged** | **12 new features** | **5 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.11.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.10.0...v5.11.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
