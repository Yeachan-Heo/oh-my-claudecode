# oh-my-claudecode v5.22.0: content rules behind, opt-in LSP apply,

## Release Notes

Release with **2 new features**, **3 bug fixes** across **5 merged PRs**.

### Highlights

- **feat(hooks): content rules behind OMC_CONTENT_RULES** (#5621)
- **feat(tools): opt-in LSP apply, tool error trace and binary analysis tools** (#5698)

### New Features

- **feat(hooks): content rules behind OMC_CONTENT_RULES** (#5621)
- **feat(tools): opt-in LSP apply, tool error trace and binary analysis tools** (#5698)

### Bug Fixes

- **fix(jev): mask a secret value on the line after its name and key prefixes behind an underscore** (#5648)
- **fix(git-guard): block omc checkpoint rollback --force and omc undo** (#5649)
- **fix(ralph-gate): keep ultragoal out of the ralplan redirect and keep inline-code anchors** (#5678)

### Stats

- **5 PRs merged** | **2 new features** | **3 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.22.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.21.0...v5.22.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
