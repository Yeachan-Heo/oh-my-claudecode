# oh-my-claudecode v5.32.0: vendor browser drivers, on-demand skills, and saved work in unattended runs

## Release Notes

This release adds the browser vendors' MCP drivers for the browser skill (#6298), moves 59 adaptive skills off the always-on list behind a new on-demand skill-router (#6299), saves work points before program calls in unattended runs (#6309), and adds feature bundles to the `omc features` panel (#6312). It also fixes team auto-merge records, feature commands, checkpoints, CLI errors and the five-hour guard. The macOS contained-fs fix (#6329) was not tested on a real Mac.

Release with **4 new features**, **11 bug fixes**, **0 security/hardening improvements**, **9 other changes** across **24 merged PRs**.

### Upgrade Notes (from v5.31.1)

- **Browser skill (#6298):** Chrome and Chromium-based browsers now use `chrome-devtools-mcp` and Firefox uses `@mozilla/firefox-mcp` with a persistent profile under `~/.omc/browser/<name>` instead of Playwright MCP. Playwright remains available with `driver: "playwright"` and is still chosen automatically for profiles with `allowedOrigins` or `storageState`. Sessions of one profile share one browser; each session sees and closes only the tabs it opened. Firefox from Snap (the default on Ubuntu) cannot read `~/.omc` and is refused with advice. The drivers were tried on Linux, not on macOS or Windows.
- **On-demand skills (#6299):** 59 adaptive skills are no longer model-invoked directly. Their `/oh-my-claudecode:<name>` commands still work; the model loads their full bodies through the new `skill-router` skill.
- **Work points in unattended runs (#6309):** with `OMC_PRESERVE_DIRTY` unset, the PreToolUse hook now saves the work tree before each program call in autopilot, ralph, team, ultragoal and graph runs, and in team workers. `OMC_PRESERVE_DIRTY=0` or `OMC_AUTO_CHECKPOINT=0` turns the points off. `omc` commands read `OMC_PRESERVE_DIRTY` from `settings.json`. More points can appear in `omc checkpoint list` (at most 200 per repository); `git push --mirror` includes them. Only work points change: copies into `omc-preserve`, the refusal of `require`, `omc teleport` and team worktree cleanup still need the setting.
- **Team auto-merge records (#6310, #6325):** merged worker tips are recorded as private refs under `refs/omc/team-merge/...`, outside `refs/heads` and `refs/tags`, so a normal `git push` does not send them (`git push --mirror` does). A worker whose work the leader dropped or rewrote is now held and the leader gets one message; the leader merges it once by hand to accept it.
- **Feature commands (#6313):** `omc features enable <id>` without `--mode` keeps the mode already in `settings.json`; `omc features doctor` no longer exits 1 on a fresh installation; a project `settings.json` no longer holds switches that only `omc` commands read.

### Highlights

- **feat(browser): drive Chrome and Firefox through their vendors' MCP servers** (#6298)
- **feat(skills): add on-demand skill router for adaptive skills** (#6299)
- **feat(checkpoint): save work before programs by default in unattended runs** (#6309)
- **feat(features): panel features in sets** (#6312)
- **fix(team): keep merged worker commits out after a leader reset and restart** (#6310)
- **fix(team): keep undone work out after a rebase, and tell the leader why a worker is held** (#6325)

### New Features

- **feat(browser): drive Chrome and Firefox through their vendors' MCP servers** (#6298)
- **feat(skills): add on-demand skill router for adaptive skills** (#6299)
- **feat(checkpoint): save work before programs by default in unattended runs** (#6309)
- **feat(features): panel features in sets, and review follow-ups for the browser, the panel and the git guard** (#6312)

### Bug Fixes

- **fix: clearer CLI errors, safer checkpoints and a smaller code index** (#6317)
- **fix(features): doctor, repeated enable and list** (#6313)
- **fix: code index on large repositories, work points, Ralph reviews and hook follow-ups** (#6307)
- **fix(team): keep merged worker commits out after a leader reset and restart** (#6310)
- **fix(team): keep undone work out after a rebase, and tell the leader why a worker is held** (#6325)
- **fix(team): build the macOS contained-fs addon on plugin installs** (#6329) — fixes #6327; not tested on a real Mac.
- **fix(five-hour-guard): check for a leftover pause file before reporting the start** (#6331)
- **fix: handle closed approval prompts on Node 24 and isolate non-git test state** (#6315)
- **fix(test): stop three timing-dependent CI failures** (#6326) — includes cleanup of temporary packs left by a timed-out git gc.
- **fix(test): give the unreachable-service stop its full time on a busy runner** (#6308)
- **fix(test): ignore session-end rollback links in the hook parity snapshot** (#6330)

### Other Changes

- **docs: add contact@layofflabs.com as the contact address** (#6323)
- **docs(tools): document IP2Location LITE DB11 as an alternative ip_lookup database** (#6305)
- **ci: report build and helper list failures before the test shards end** (#6328)
- **test(features): cover a setting whose off value is also a mode** (#6316)
- **test(watch-pr): remove two races from the SIGINT shutdown test** (#6318)
- **test(parity): settle detached hook workers before snapshot** (#6319)
- **test(session-start): wait for a late wiki child before checking and cleaning up** (#6320)
- **test: harden intermittent process and cleanup races** (#6322)
- **test: do not call a dead process alive on a second look** (#6336)

### Stats

- **24 PRs merged** | **4 new features** | **11 bug fixes** | **0 security/hardening improvements** | **9 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.32.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.31.1...v5.32.0

## Contributors

Thank you to all contributors who made this release possible!

@iyoda @kim-ip2location @maciekod @Yeachan-Heo
