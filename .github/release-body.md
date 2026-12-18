# oh-my-claudecode v5.16.0: add OMC_ENABLE_TOOLS opt-in, snapshot dirty worktrees, start the first

## Release Notes

Release with **11 new features**, **2 other changes** across **13 merged PRs**.

### Highlights

- **feat: add OMC_ENABLE_TOOLS opt-in tool groups and shared tool helpers** (#5605)
- **feat(guardrails): snapshot dirty worktrees before destructive git and removals** (#5622)
- **feat(task-list): start the first pending task when no task is in progress** (#5642)
- **feat(provider): classify account responses for the gate** (#5636)
- **feat(provider): account pool core with sticky selection and soft pin** (#5635)

### New Features

- **feat: add OMC_ENABLE_TOOLS opt-in tool groups and shared tool helpers** (#5605)
- **feat(guardrails): snapshot dirty worktrees before destructive git and removals** (#5622)
- **feat(task-list): start the first pending task when no task is in progress** (#5642)
- **feat(provider): classify account responses for the gate** (#5636)
- **feat(provider): account pool core with sticky selection and soft pin** (#5635)
- **feat(model-overlay): add the opt-in model behavior overlay** (#5627)
- **feat(jev): add OMC_JEV_DIAG diagnostic log for resolver requests** (#5646)
- **feat(tools): group search and LSP output by directory and file behind OMC_GROUPED_OUTPUT** (#5615)
- **feat(cli): add omc tasks to show the agent task lists** (#5652)
- **feat(provider): record retry and rate-limit headers of proxy answers** (#5633)
- **feat(persistent-mode): opt-in Stop background-wait release and context output** (#5593)

### Other Changes

- **Gate SubagentStop on a VERDICT field behind OMC_VERDICT_GATE** (#5611)
- **Take graph node route from ROUTE/SCORE output behind OMC_GRAPH_OUTPUT_ROUTE** (#5610)

### Stats

- **13 PRs merged** | **11 new features** | **0 bug fixes** | **0 security/hardening improvements** | **2 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.16.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.15.0...v5.16.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
