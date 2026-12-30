# oh-my-claudecode v5.31.2: opt-in features, automatic checkpoints, and quieter hooks

## Release Notes

v5.31.0 and v5.31.1 were tagged but not published: their release tests failed on Node 24 before anything was published, so this release replaces them.

The stdin approval prompt no longer calls pause or resume on a closed readline interface under Node 24, so a prompt whose input closed fails closed to `denied` instead of rejecting with `ERR_USE_AFTER_CLOSE`.

#6267 stops `context-guard-stop` from blocking a stop to ask for `/compact`; it shows one notice per session and continues. #6296 stops `post-tool-verifier` from repeating the same success advisories on every tool call, so hook context stays bounded.

This release carries the combined #6134 set, #6240, and the dev PRs merged after it. #6134 contains 118 PRs and #6240 contains 4 PRs; both are counted separately from the 50 merged PRs below.

### Upgrade Notes (from v5.30.1)

Most new features are off until their switch is set. The `omc features` panel lists the switches and their state.

Changes without a switch:

- Plan after clear (#6186): the plan reminder and the on-request handoff are on by default. `OMC_PLAN_REMINDER=0` and `OMC_HANDOFF=0` turn them off. The injected-rules state is cleared at compaction, so Cursor and Copilot rules inject again.
- Failure series (#6188): repeated tool failures are counted by tool and error signature; a mutating command with a recognized target path is keyed by the path. A success with the same call key ends its series. `OMC_JEV_FAILURE_SERIES=0` restores the old bare-tool series.
- Office documents (#6192): the `document_read` tool group is on by default and refuses files that a Read deny or ask rule may cover. `OMC_DISABLE_TOOLS=document` hides it. Legacy .doc, .xls and .ppt files still need `OMC_ENABLE_LEGACY_OFFICE=1`.
- Automatic checkpoints (#6205): checkpoints are on by default in a git repository, except at the filesystem root, your home folder or a folder above it. `OMC_AUTO_CHECKPOINT=0` turns them off; `OMC_AUTO_CHECKPOINT=1` also enables them outside git. The `undo` skill ships with this release.
- Attention (#6218): `omc attention` lists waiting sessions and OMC items without a switch. `omc attention reply` and the status-line cache need `OMC_ATTENTION=1`. Interrupted sessions appear once `OMC_RECOVER=1` writes recovery records.
- Known command output (#6226): long `go test` output is cut by default. `OMC_COMPRESS_OUTPUT=1` runs every known filter; `OMC_COMPRESS_OUTPUT=0` turns the cut off.

Turned on by a switch:

- Credential masking in tool output (#6203) is off by default. `OMC_REDACT_TOOL_OUTPUT=1` turns it on.
- Edit claims (#6201) are off by default. `OMC_FILE_LOCKS=1` turns them on; a file held by another live owner then gives a warning instead of a denial.

Removed:

- The Jev points `skill-trigger`, `task-size`, `slop-warning` and `ralph-verdict` are removed (#6074). `learner-extraction` stays. `omc jev status` and `omc doctor jev` report the removed names as ignored.
- The `project_memory_add_note` MCP tool is removed (#6172). Remember requests now go to one store, calls to the tool fail as an unknown tool, and existing notes are kept.
- The `setup-init` and `setup-maintenance` hook routes are removed (#6173). The session-end stale-state sweep now removes only files of sessions that are gone.
- The GitHub star request and `omc config-star-reminder` are removed (#6195). `omc gui` and `omc sparkshell` stay. `omc teleport` still works and prints a notice that it is removed in the next major release.
- Eleven retired-name stub skills are removed, including `deep-dive` (#6198): `ccg`, `deep-dive`, `learner`, `mcp-setup`, `merge-readiness`, `omc-reference`, `omc-teams`, `sciomc`, `ultraqa`, `ultrawork` and `writer-memory`.
- Dead prompt SSOT code and the executor benchmark are removed (#6212). Several public names are announced in `docs/MIGRATION.md` for removal in the next major; they still work in this release.
- The earlier `omc voice` command and its hook wiring are removed. Voice calls and Telegram voice messages stay. A new `omc voice serve` command is available with `OMC_VOICE_CALL=1` (#6240).

### Highlights

- **fix(guard): context-guard-stop no longer blocks a stop to ask for /compact; it shows one notice per session and continues** (#6267)
- **fix(hooks): stop repeated post-tool-verifier context growth** (#6296)
- **Combine 118 open PRs: opt-in features, hook and team fixes, and cleanup** (#6134)
- **feat: finish features that were never wired up, and add calls, channels and the features panel** (#6240)
- **feat(checkpoint): save the work tree before every program call** (#6282)
- **feat(team): guard a Claude worker's push in git under the PR flow** (#6281)
- **feat(web-search): send X-Pplx-Integration header on Perplexity Search** (#6270)
- **feat(hooks): refer to an earlier reply by a short ID instead of pasting it** (#5722)
- **feat(team): support headless herdr-core workers via hc** (#5350)
- **perf(worktree-paths): start no git process outside a repository** (#6269)

### New Features

- **feat(team): support headless herdr-core workers via hc** (#5350)
- **feat(hooks): refer to an earlier reply by a short ID instead of pasting it** (#5722)
- **feat: finish features that were never wired up, and add calls, channels and the features panel** (#6240)
- **perf(worktree-paths): start no git process outside a repository** (#6269)
- **feat(web-search): send X-Pplx-Integration header on Perplexity Search** (#6270)
- **feat(team): guard a Claude worker's push in git under the PR flow** (#6281)
- **feat(checkpoint): save the work tree before every program call** (#6282)

### Bug Fixes

- **fix(team): align stalled-waiters delivery and jsonl dedup with mailbox-outstanding** (#6301)
- **fix(glob): preserve path-segment boundaries for \*\*/ patterns** (#6300)
- **fix(hooks): stop repeated post-tool-verifier context growth** (#6296)
- **fix: review follow-ups for work points, the acp_run guard and features show** (#6294)
- **fix: close review follow-ups in process checks, checkpoints, agent definitions and the features screen** (#6292)
- **fix: read nested agent definitions for model routing and count processes with live threads as running** (#6291)
- **fix: close more review follow-ups in checkpoints, the git guard, the features panel and process checks** (#6290)
- **fix(guard): check the time limit while scanning PowerShell for git and gh calls** (#6289)
- **fix: review follow-ups, batch 11** (#6288)
- **fix: stop the project session manager on an unreadable worktree root, and close more review follow-ups** (#6285)
- **fix: respect a user's own agents and Claude model names, and close more review follow-ups** (#6284)
- **fix: honor an autopilot pause in the bridge, and close more review follow-ups** (#6280)
- **fix(guard): apply the PR flow to the command that trap runs** (#6279)
- **fix(guard): keep the dirty worktree when a push shares the line** (#6278)
- **fix(guard): read the command that trap runs** (#6276)
- **fix: count a downscaled required picture, and close more review follow-ups** (#6275)
- **fix: refuse to write a repeated setting, and close more review follow-ups** (#6273)
- **fix(hooks): let OMC_ROUTING_FORCE_INHERIT=false win over config files** (#6271)
- **fix: stop asking the session to run /compact, and close more review follow-ups** (#6267)
- **fix: second batch of review follow-ups and three small features** (#6261)
- **fix: close the review follow-ups of #6240 and #6257** (#6260)
- **fix(team): remove worker spawn exception and accept skip reason for required plans** (#6259)
- **fix(hooks): deny Agent delegation in team workers in both PreToolUse runtimes** (#6258)
- **fix: follow-up fixes from the reviews of #6134, #6218 and #6245** (#6257)
- **fix(test): make the local-service idle-stop wait condition-based and monotonic** (#6255)
- **fix(hooks): write `<remember>` notes from Agent tool output in the plugin hook** (#6253)
- **fix(checkpoint): keep snapshot index mtime so same-second edits are seen** (#6251)
- **fix(tools): reject ast_grep patterns that crash the native binding** (#5841)
- **fix(guardrails): stop stale ralph-state from blocking git push outside the repo** (#5820)

### Other Changes

- **ci: accept the digest line in the release smoke test** (#6303)
- **test(claude-md): validate digest-aware managed block in shipping tests** (#6302)
- **Add a reading limit for PowerShell commands and further review follow-ups** (#6287)
- **Close the open git guard findings and further review follow-ups** (#6286)
- **test: fix three flaky tests that fail CI** (#6277)
- **ci: skip the release acceptance step on heads that predate its script** (#6274)
- **ci: report list and count mismatches from the lint job** (#6272)
- **ci: fail releases whose committed plugin build is outdated** (#6265)
- **test: wait for tuner and merge poller outcomes instead of sleeping** (#6256)
- **test(five-hour-guard): run the guard tests concurrently** (#6254)
- **chore(lint): stop src/lib from gaining imports of higher layers** (#6252)
- **test(team): run the auto-merge refusal test in its own repository** (#6250)
- **Combine 118 open PRs: opt-in features, hook and team fixes, and cleanup** (#6134)
- **test(team): retry Windows supervisor test temp cleanup on EBUSY/ENOTEMPTY/EPERM** (#5584)

### Contained PRs

**#6134** combines **118 PRs** (below), counted separately from the 50 merged PRs above. **#6240** contains **4 PRs** (#6015, #6018, #6019 and #6228), also counted separately. **#6257** contains 13 follow-up fix commits and no separate PRs. Most new features are off until their switch is set; the default-on changes and removals are listed under Upgrade Notes.

#### Contained in #6134 (118 PRs)

- **Features (50):** #5959, #5960, #5961, #5963, #5965, #5966, #5967, #5969, #5971, #5973, #5975, #5976, #5977, #5979, #5981, #5982, #5985, #5986, #5988, #5989, #5990, #5991, #5994, #5995, #5996, #5998, #5999, #6000, #6002, #6003, #6004, #6005, #6006, #6007, #6009, #6010, #6011, #6012, #6013, #6014, #6016, #6017, #6061, #6165, #6166, #6181, #6182, #6204, #6218, #6227
- **Fixes and other changes (62):** #6071, #6133, #6135, #6137, #6138, #6139, #6140, #6141, #6142, #6143, #6144, #6145, #6146, #6147, #6148, #6149, #6150, #6151, #6152, #6155, #6156, #6158, #6160, #6161, #6162, #6163, #6164, #6168, #6169, #6170, #6171, #6174, #6176, #6177, #6180, #6183, #6184, #6185, #6186, #6187, #6188, #6189, #6190, #6191, #6192, #6193, #6194, #6199, #6200, #6201, #6203, #6205, #6206, #6207, #6208, #6209, #6210, #6213, #6214, #6216, #6221, #6226
- **Removals (6):** #6074, #6172, #6173, #6195, #6198, #6212

#### Contained in #6240 (4 PRs)

- **feat(notifications): answer GitHub mentions with a headless Claude run** (#6015)
- **feat(notifications): group persona, chat schedules and QQ outbound media** (#6018)
- **feat: add OpenAI-shaped routes to omc serve and the WhatsApp Cloud and Teams channels** (#6019)
- **Start autonomous memory once a day from a main session, with consent** (#6228)

### Stats

- **50 PRs merged** | **7 new features** | **29 bug fixes** | **0 security/hardening improvements** | **14 other changes**
- **Counted separately:** **118 PRs contained in #6134** | **4 PRs contained in #6240**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.31.2
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.30.1...v5.31.2

## Contributors

Thank you to all contributors who made this release possible!

@Bensonluo @iyoda @maciekod @seunggabi @xqnode @Yeachan-Heo
