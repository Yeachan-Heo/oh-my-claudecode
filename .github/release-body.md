# oh-my-claudecode v5.17.0: accounts list in, checkpoint before a, mask credential patterns

## Release Notes

Release with **4 new features** across **4 merged PRs**.

### Highlights

- **feat(provider): accounts list in the profile with strict entry validation** (#5634)
- **feat(jev): checkpoint before a Jev compaction under OMC_JEV_CHECKPOINT** (#5647)
- **feat(hooks): mask credential patterns in tool results behind OMC_REDACT_TOOL_OUTPUT** (#5616)
- **feat(hooks): block main-session writes outside plan roots while planning** (#5606)

### New Features

- **feat(provider): accounts list in the profile with strict entry validation** (#5634)
- **feat(jev): checkpoint before a Jev compaction under OMC_JEV_CHECKPOINT** (#5647)
- **feat(hooks): mask credential patterns in tool results behind OMC_REDACT_TOOL_OUTPUT** (#5616)
- **feat(hooks): block main-session writes outside plan roots while planning** (#5606)

### Stats

- **4 PRs merged** | **4 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.17.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.16.0...v5.17.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski
