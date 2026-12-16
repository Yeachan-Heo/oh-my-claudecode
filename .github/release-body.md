# oh-my-claudecode v5.8.10: Maintenance release with opt-in guards, provider routing, and team improvements

## Release Notes

Release with **17 new features**, **18 bug fixes**, **4 test improvements** across **54 commits**.

### Highlights

- **feat(hooks): opt-in session guards (all off by default)** (#5077)
- **feat(tools): opt-in five-hour limit guard with a PreToolUse hook and a settings tool** (#5119)
- **feat(jev): opt-in token cascade and move-to-file stages for compaction** (#5080)
- **feat(team): pane tree kill, escalation field, task list, ultragoal plan** (#5074)
- **feat(team): run team workers on an alternative provider via a profile** (#5081)

### Features

- **feat(agents): keep the desktop app tool schemas out of the bundled subagents** (#5182)
- **feat(agents): tighten agent prompts and make cache repair reversible** (#5072)
- **feat(jev): opt-in token cascade and move-to-file stages for compaction** (#5080)
- **feat(jev): calibrated five-level effort for model-routing** (#4940)
- **feat(jev): opt-in routing hints for large mechanical work** (#4936)
- **feat(hooks): deny writes to /dev in the opt-in shell checks** (#5161)
- **feat(hooks): add opt-in tail, usage, attachment and registry options to Jev compaction** (#5189)
- **feat(hooks): hold back private-path contents that reach Jev without the path in the call** (#5193)
- **feat(hooks): opt-in hook timing and offline diagnostics for hooks, compaction and advisor use** (#5106)
- **feat(hooks): rate blocks of text with Jev, lower them with the results in a second round and merge series of traces** (#5165)
- **feat(skills): add reframe - learn the expert words for what the user is building** (#5179)
- **feat(team): run team workers on an alternative provider via a profile** (#5081)
- **feat(team): pane tree kill, escalation field, task list, ultragoal plan** (#5074)
- **feat(team): auto-commit .github and .git* file changes** (#5160)
- **feat(tools): opt-in five-hour limit guard with a PreToolUse hook and a settings tool** (#5119)
- **feat(tools): weekly limit and model bucket pauses in the five-hour guard** (#5190)
- **feat(hooks): opt-in session guards (all off by default)** (#5077)

### Bug Fixes

- **fix(advisor): add finite deadline to muse exec to prevent hangs** (#5176) (#5177)
- **fix(ask): mirror Muse ask guard in standalone hook and document Muse in README** (#4343)
- **fix(ask): remove stale Windows guard note for antigravity** (#5146)
- **fix(hooks): let SessionEnd hooks exit when stdin stays open and empty** (#5188)
- **fix(hooks): honor a longer pool lock budget and reduce load dependence** (#5186)
- **fix(hooks): resolve hook storage via OMC_HOME/XDG path helpers** (#5141) (#5144)
- **fix(jev): align two tests with masks that landed after them** (#5187)
- **fix(jev): Stop completion output, Noul probabilities, loop-continuation excerpt, parent-message notices** (#4923)
- **fix(hud): count tool, agent and skill calls over the whole transcript** (#5185)
- **fix(muse): improve settings.json hooks configuration fallback** (#5151)
- **fix(permission-handler): read the project's settings.json** (#5163)
- **fix(project-memory): track hot paths whose names only contain an ignored word** (#5137)
- **fix(psm): keep & in rendered PR and issue text** (#5172)
- **fix(provider): worker options before --, null quota document fails open** (#5198)
- **fix(rules-injector): recognize .github/instructions on Windows** (#5171)
- **fix(session-end): count agents from the session-scoped tracker file** (#5166)
- **fix(stop-hook): remove continue:false from keep-working prompts** (#5157)
- **fix(update): bound interactive npm install at 600 s and name the timeout** (#5192)

### Test Improvements

- **test(five-hour-guard): shift the nested golden reset dates to the day of the run** (#5194)
- **test(learner): cover saveInvocationHistory under OMC_HOME** (#5141) (#5159)
- **test(jev): align two tests with the masks that landed after them** (#5187)
- **test(jev): measure linearity instead of a 50 ms wall-clock budget in the million-slash guard** (#5116)

### Other Changes

- **fix(deps): audit fix - 23 vulnerabilities fixed via npm audit fix** (#5170)
- **fix(jev-mask): mask secrets in linear time, and field names in other languages** (#5033)
- **fix(release): Guard release-body.md against stale version metadata** (#5174)

### Stats

- **54 commits** | **17 new features** | **18 bug fixes** | **4 test improvements** | **1 security fix** | **14 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.8.10
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.8.9...v5.8.10
