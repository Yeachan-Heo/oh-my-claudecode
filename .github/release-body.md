# oh-my-claudecode v5.8.10: Comprehensive release with Jev enhancements, hook improvements, and security updates

## Release Notes

v5.8.10 is a comprehensive maintenance and feature release that consolidates 41 commits of improvements across hook storage, Jev security masking, five-hour rate limiting, team worker enhancements, and dependency security fixes. Key improvements include OMC_HOME support in hooks, Jev token cascade stages, optional rate-limit guard with model bucket pausing, team worker alternative provider support, and comprehensive secret/key masking.

### Highlights

- **feat(hooks): resolve hook storage via OMC_HOME/XDG path helpers** (#5141, #5144) — hooks now respect OMC_HOME environment variable
- **feat(jev): opt-in token cascade and move-to-file stages for compaction** (#5080) — enhanced compaction pipeline with new stages
- **feat(tools): opt-in five-hour limit guard with PreToolUse hold hook** (#5119) — rate limiting for long sessions with model bucket pausing
- **feat(team): run team workers on alternative provider via profile** (#5081) — enhanced team worker provider flexibility
- **feat(jev): opt-in masks for private paths, prose secrets, gsk_, xai- and ASIA keys** (#5184) — comprehensive secret masking improvements
- **fix(deps): audit fix - 23 vulnerabilities fixed via npm audit fix** (#5170) — security patch for dependencies

### Features

- **feat(hooks): resolve hook storage via OMC_HOME/XDG path helpers** (#5141, #5144) — hooks now respect OMC_HOME environment variable
- **feat(hooks): opt-in session guards** (#5077) — session-level guardrails (all off by default)
- **feat(jev): opt-in token cascade and move-to-file stages for compaction** (#5080) — enhanced compaction pipeline
- **feat(hooks): opt-in hook timing and offline diagnostics** (#5106) — hooks, compaction and advisor instrumentation
- **feat(hooks): deny writes to /dev in opt-in shell checks** (#5161)
- **feat(agents): tighten agent prompts and make cache repair reversible** (#5072) — improved bundled agent directives
- **feat(team): pane tree kill, escalation field, task list, ultragoal plan** (#5074) — enhanced team worker coordination
- **feat(team): run team workers on alternative provider via profile** (#5081)
- **feat(tools): opt-in five-hour limit guard with PreToolUse hold hook** (#5119) — rate limiting for long sessions
- **feat(hooks): rate blocks of text with Jev, lower them with results and merge traces** (#5165) — optional compaction block rating
- **feat(jev): opt-in working-directory root for pointer expansion, delivery guard alarm, session launcher options** (#5175)
- **feat(agents): keep desktop app tool schemas out of bundled subagents** (#5182)
- **feat(hooks): archive tool calls and results a compaction cuts** (#5168) — compaction audit trail
- **feat(jev): opt-in masks for private paths, prose secrets, gsk_, xai- and ASIA keys** (#5184) — enhanced secret masking
- **feat(hooks): add opt-in tail, usage, attachment and registry options to Jev compaction** (#5189)
- **feat(tools): weekly limit and model bucket pauses in five-hour guard** (#5190)
- **feat(skills): add reframe - learn the expert words for what the user is building** (#5179)

### Bug Fixes

- **fix(hooks): resolve hook storage via OMC_HOME/XDG path helpers** (#5141, #5144) — hook path resolution (Fixes #5141)
- **docs(ask): remove stale Windows guard note for antigravity** (#5146)
- **fix: standardize consensus plan verdict tokens and naming** (#5155) (Fixes #5150)
- **fix: stop-hook protocol - remove continue:false from keep-working prompts** (#5157) (Fixes #5147)
- **fix: use session-aware paths in persistent-mode stop hooks** (#5153) (Fixes #5148)
- **fix: prevent prompt injection in PSM template rendering** (#5154) (Fixes #5149)
- **fix(team): auto-commit .github and .git* file changes** (#5160)
- **fix(jev-mask): mask secrets in linear time, field names in other languages** (#5033)
- **fix(jev): mask every point's state before sent or logged** (#5064)
- **fix(permission-handler): read the project's settings.json** (#5163)
- **fix(hooks): close six bypasses of /dev guard** (#5162) — wrapper options, env -S, archive members, eval --, quoted newline
- **fix(tools): five-hour guard keeps pausing beside unreadable hook commands** (#5167)
- **fix(hooks): keep keyword detection linear on blank lines and space runs** (#5183)
- **fix(hud): count tool, agent and skill calls over whole transcript** (#5185)
- **fix(jev): honor longer pool lock budget and reduce load dependence** (#5186)
- **fix(jev): align two tests with #5184 masks** (#5187)
- **fix(hooks): let SessionEnd hooks exit when stdin stays open and empty** (#5188)
- **fix(advisor): add finite deadline to muse exec to prevent hangs** (#5176, #5177)
- **fix(release-body): guard against stale version metadata** (#5174) (Fixes #5173)
- **fix(rules-injector): recognize .github/instructions on Windows** (#5171)
- **fix(deps): audit fix - 23 vulnerabilities fixed via npm audit fix** (#5170) (Fixes #5169)
- **fix(psm): keep & in rendered PR and issue text** (#5172)
- **fix(update): bound interactive npm install at 600 s and name the timeout** (#5192)

### Test Improvements

- **test(learner): cover saveInvocationHistory under OMC_HOME** (#5159)
- **test(five-hour-guard): shift nested golden reset dates to day of run** (#5194)

### Stats

- **41 PRs merged** | **17 new features** | **24 bug fixes** | **2 security/hardening improvements** | **1 other change**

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
