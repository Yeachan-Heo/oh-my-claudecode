# oh-my-claudecode v5.31.0: save the work, guard a Claude, send X-Pplx-Integration header

## Release Notes

#6267: context-guard-stop no longer blocks a stop to ask for /compact; it shows one notice per session and continues.

Release with **4 new features**, **22 bug fixes**, **5 other changes** across **33 merged PRs**.

### Highlights

- **fix(guard): context-guard-stop no longer blocks a stop to ask for /compact; it shows one notice per session and continues** (#6267)
- **fix(hooks): stop repeated post-tool-verifier context growth** (#6296)
- **feat(checkpoint): save the work tree before every program call** (#6282)
- **feat(team): guard a Claude worker's push in git under the PR flow** (#6281)
- **feat(web-search): send X-Pplx-Integration header on Perplexity Search** (#6270)
- **perf(worktree-paths): start no git process outside a repository** (#6269)

### New Features

- **feat(checkpoint): save the work tree before every program call** (#6282)
- **feat(team): guard a Claude worker's push in git under the PR flow** (#6281)
- **feat(web-search): send X-Pplx-Integration header on Perplexity Search** (#6270)
- **perf(worktree-paths): start no git process outside a repository** (#6269)

### Bug Fixes

- **fix(team): align stalled-waiters delivery and jsonl dedup with mailbox-outstanding** (#6301)
- **fix(glob): preserve path-segment boundaries for **/ patterns** (#6300)
- **fix(hooks): stop repeated post-tool-verifier context growth** (#6296)
- **fix: review follow-ups for work points, the acp_run guard and features show** (#6294)
- **fix: close review follow-ups in process checks, checkpoints, agent definitions and the features screen** (#6292)
- **fix: close more review follow-ups in checkpoints, the git guard, the features panel and process checks** (#6290)
- **fix: read nested agent definitions for model routing and count processes with live threads as running** (#6291)
- **fix(guard): check the time limit while scanning PowerShell for git and gh calls** (#6289)
- **fix: review follow-ups, batch 11** (#6288)
- **fix: stop the project session manager on an unreadable worktree root, and close more review follow-ups** (#6285)
- **fix: respect a user's own agents and Claude model names, and close more review follow-ups** (#6284)
- **fix(guard): read the command that trap runs** (#6276)
- **fix: honor an autopilot pause in the bridge, and close more review follow-ups** (#6280)
- **fix: count a downscaled required picture, and close more review follow-ups** (#6275)
- **fix(guard): apply the PR flow to the command that trap runs** (#6279)
- **fix(guard): keep the dirty worktree when a push shares the line** (#6278)
- **fix: refuse to write a repeated setting, and close more review follow-ups** (#6273)
- **fix(hooks): let OMC_ROUTING_FORCE_INHERIT=false win over config files** (#6271)
- **fix: stop asking the session to run /compact, and close more review follow-ups** (#6267)
- **fix: second batch of review follow-ups and three small features** (#6261)
- **fix: close the review follow-ups of earlier batches** (#6260)

### Other Changes

- **ci: accept the digest line in the release smoke test** (#6303)
- **Add a reading limit for PowerShell commands and further review follow-ups** (#6287)
- **Close the open git guard findings and further review follow-ups** (#6286)
- **ci: skip the release acceptance step on heads that predate its script** (#6274)
- **ci: report list and count mismatches from the lint job** (#6272)
- **ci: fail releases whose committed plugin build is outdated** (#6265)

### Stats

- **33 PRs merged** | **4 new features** | **22 bug fixes** | **0 security/hardening improvements** | **5 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.31.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.30.1...v5.31.0

## Contributors

Thank you to all contributors who made this release possible!

@Bensonluo @iyoda @maciejdrazkowski @seunggabi @xqnode @Yeachan-Heo
