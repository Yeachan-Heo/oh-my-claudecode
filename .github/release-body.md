# oh-my-claudecode v5.14.0: bound scoring requests, skip rule and

## Release Notes

Release with **2 new features** across **2 merged PRs**.

### Highlights

- **feat(jev): bound scoring requests to the Jev window under OMC_JEV_COMPACT_FULL_INPUT=active** (#5594)
- **feat(hooks): skip rule and AGENTS files that Claude Code loads natively** (#5571)

### New Features

- **feat(jev): bound scoring requests to the Jev window under OMC_JEV_COMPACT_FULL_INPUT=active** (#5594)
- **feat(hooks): skip rule and AGENTS files that Claude Code loads natively** (#5571)

### Stats

- **2 PRs merged** | **2 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.14.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.13.0...v5.14.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
