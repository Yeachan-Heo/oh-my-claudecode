# oh-my-claudecode v5.12.0: add the inline, let parallel executors, add tools allowlist

## Release Notes

Release with **7 new features**, **1 security improvement**, **3 bug fixes** across **15 merged PRs**.

### Highlights

- **feat(jev-compaction): add the inline binding row behind a default-off constant** (#5583)
- **feat(agents): let parallel executors hand build and test runs to the parent** (#5579)
- **feat(agents): add tools allowlist to read-only agents** (#5575)
- **feat(ralph): reuse verify results for an unchanged tree behind OMC_RALPH_VERIFY_REUSE** (#5572)
- **feat(subagent-tracker): count subagent transcript tokens at stop** (#5570)
- **fix(security): project omc.jsonc can only tighten user security settings** (#5587)

### New Features

- **feat(jev-compaction): add the inline binding row behind a default-off constant** (#5583)
- **feat(agents): let parallel executors hand build and test runs to the parent** (#5579)
- **feat(agents): add tools allowlist to read-only agents** (#5575)
- **feat(ralph): reuse verify results for an unchanged tree behind OMC_RALPH_VERIFY_REUSE** (#5572)
- **feat(subagent-tracker): count subagent transcript tokens at stop** (#5570)
- **feat(skills): flag suspicious autoresearch iterations** (#5577)
- **feat(jev): trace superseded stop-hook rows behind OMC_JEV_COMPACT_HOOK_ROWS** (#5582)

### Security & Hardening

- **fix(security): project omc.jsonc can only tighten user security settings** (#5587)

### Bug Fixes

- **fix(agents): restore the executor task list step and update prompt budgets** (#5588)
- **fix(tools): report and refuse unsafe ast_grep_replace writes** (#5573)
- **fix(ultragoal): name the status output as the aggregate /goal completion proof** (#5569)

### Refactoring

- **refactor(agents): cap agent prompt size and drop motivational prose** (#5580)
- **refactor(skills): split deep-interview into core and helper files** (#5567)

### Documentation

- **docs(skills): move rarely used omc-doctor and team sections out of SKILL.md** (#5576)
- **docs(skills): add re-review round rules to plan, ralplan and ultragoal** (#5568)

### Stats

- **15 PRs merged** | **7 new features** | **3 bug fixes** | **1 security/hardening improvement** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.12.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.11.0...v5.12.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
