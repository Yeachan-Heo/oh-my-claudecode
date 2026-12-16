# oh-my-claudecode v5.10.0: run Lean inside, run the lint

## Release Notes

Release with **2 new features**, **9 bug fixes**, **1 other change** across **24 merged PRs**.

### Highlights

- **feat(statechart): run Lean inside the existing statechart command** (#5497)
- **perf(ci): run the lint and path-gate jobs on Node 24** (#5353)

### New Features

- **feat(statechart): run Lean inside the existing statechart command** (#5497)
- **perf(ci): run the lint and path-gate jobs on Node 24** (#5353)

### Bug Fixes

- **fix(release): keep docs/jev/evidence out of the npm package** (#5533)
- **fix(ultragoal): point the final gate at an existing review path** (#5524)
- **fix(skills): keep loop stop rules within the first 19,000 bytes** (#5521)
- **fix(hooks): skip node_modules in rules and directory README injectors** (#5526)
- **fix(hooks): treat Agent like Task in post-tool-verifier** (#5527)
- **fix(hooks): remove PreCompact entries whose systemMessage Claude Code discards** (#5528)
- **fix(hooks): record project-memory hot paths when run through run.cjs** (#5522)
- **fix(hooks): support opting out of context-guard-stop** (#5360)
- **fix(session-start): read MachineGuid in the Windows occupancy batch** (#5500)

### Refactoring

- **refactor(state): resolve state paths through resolveSessionStatePaths** (#5516)
- **refactor(team): keep binary resolver un-deprecated and drop v1 runtime types from runtime-cli** (#5515)
- **refactor(installer): read hook settings from HOOKS_SETTINGS_CONFIG_NODE** (#5514)
- **refactor(team): stop building the unused second team CLI (src/cli/team.ts)** (#5242)

### Documentation

- **docs(agents): fix dead reference and contradiction in executor and git-master prompts** (#5525)

### Other Changes

- **chore(project-memory): mark three uncalled helpers @deprecated** (#5523)

### Stats

- **24 PRs merged** | **2 new features** | **9 bug fixes** | **0 security/hardening improvements** | **1 other change**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.10.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.9.0...v5.10.0

## Contributors

Thank you to all contributors who made this release possible!

@iyoda @maciejdrazkowski @pangpang778 @seunggabi @Yeachan-Heo
