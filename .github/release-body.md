# oh-my-claudecode v5.27.0: account notices, gateway, add the SQL, attest worker CLI

## Release Notes

Release with **6 new features** across **6 merged PRs**.

### Highlights

- **feat(provider): account notices, gateway restart and account status line in account sessions** (#5641)
- **feat(tools): add the SQL validator for the read-only SQLite reader** (#5794)
- **feat(team): attest worker CLI binaries at preflight and before launch spawns behind OMC_WORKER_BINARY_ATTEST** (#5757)
- **feat(tools): add the opt-in research_ledger tool** (#5775)
- **feat(cli): add omc term for named Claude Code shell sessions** (#5767)

### New Features

- **feat(provider): account notices, gateway restart and account status line in account sessions** (#5641)
- **feat(tools): add the SQL validator for the read-only SQLite reader** (#5794)
- **feat(team): attest worker CLI binaries at preflight and before launch spawns behind OMC_WORKER_BINARY_ATTEST** (#5757)
- **feat(tools): add the opt-in research_ledger tool** (#5775)
- **feat(cli): add omc term for named Claude Code shell sessions** (#5767)
- **feat(provider): enable and disable accounts in an account session** (#5639)

### Stats

- **6 PRs merged** | **6 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.27.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.26.0...v5.27.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski
