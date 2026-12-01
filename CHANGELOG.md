# oh-my-claudecode v5.8.10: Maintenance release with opt-in guards, provider routing, and team improvements

## Release Notes

Release with **17 new features**, **18 bug fixes**, **4 test improvements** across **54 commits**.

### Highlights

- **feat(hooks): opt-in session guards (all off by default)** (#5077)
- **feat(tools): opt-in five-hour limit guard with a PreToolUse hold hook and a settings tool** (#5119)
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
- **feat(hooks): rate blocks of text with Jev, lower them with the results in a second round and merge series of traces** (#5165) — `OMC_JEV_COMPACT_BLOCKS` (off by default)
- **feat(skills): add reframe - learn the expert words for what the user is building** (#5179)
- **feat(team): run team workers on an alternative provider via a profile** (#5081)
- **feat(team): pane tree kill, escalation field, task list, ultragoal plan** (#5074)
- **feat(team): auto-commit .github and .git* file changes** (#5160)
- **feat(tools): opt-in five-hour limit guard with a PreToolUse hold hook and a settings tool** (#5119)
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
- **chore(release): finish v5.8.10 bump and rebuild dist/bridge**

### Stats

- **54 commits** | **17 new features** | **18 bug fixes** | **4 test improvements** | **1 security fix** | **14 other changes**


---

# oh-my-claudecode v5.8.10: Maintenance release with opt-in guards, provider routing, and team improvements



---

# oh-my-claudecode v5.8.9: Maintenance release with provider parsing, trust dialog, and graph improvements

## Release Notes

v5.8.9 is a maintenance patch that stabilizes provider flag parsing, improves team worker trust dialog handling, and enhances graph-based status reporting. Key improvements include Bedrock/Vertex provider detection, mid-draw trust dialog recovery, and optional panel quota wait for workspace management.

### Features

- **feat(graph): signal cleanup, status and gc; opt-in panel quota wait** (#5084) — adds graph-based workspace cleanup and optional quota wait for panel management
- **feat(session-end): forward OMC_HOME/XDG roots to detached worker** (#5140) — improves environment variable forwarding for session teardown

### Bug Fixes

- **fix: consistent provider flag parsing for Bedrock/Vertex** (#5132) — resolves provider detection issues (Fixes #5131)
- **fix(team): wait out a Claude trust dialog captured mid-draw instead of typing into it** (#5135) — prevents premature input during trust prompts
- **fix(project-memory): track hot paths whose names only contain an ignored word** (#5137) — fixes hot-path tracking with filtered keywords (Fixes #5136)

---

# oh-my-claudecode v5.8.8: Maintenance release with named-model routing support

## Release Notes

v5.8.8 is a maintenance patch that stabilizes named-model routing support. Key improvements include opt-in Bedrock inference-profile ID recognition and improved SessionStart provider detection.

### Features

- **feat(jev): opt-in named-model routing for Bedrock inference profiles** (#5118) — introduces `OMC_JEV_MODEL_ROUTING_NAMED_MODELS` environment variable to route named models to Bedrock with inference-profile ID support
- **feat(session-start): improved provider detection with CLAUDE_MODEL/ANTHROPIC_MODEL trimming** (#5118)

### Bug Fixes

- **test(jev): await shadow resolver before context cleanup** (#5126)

---

# oh-my-claudecode v5.8.7: Consolidation release with Jev improvements and team fixes

## Release Notes

v5.8.7 is a consolidation patch release that includes 25 feature enhancements, 92 bug fixes, and 12 test improvements across 241 commits of development work. Key improvements include advanced Jev model routing and breaker controls, team worker lifecycle fixes, Windows platform hardening, and comprehensive test coverage improvements. This release consolidates all fixes and features that were blocked from publication in prior versions.

### Features

- **feat(jev): opt-in breaker and per-minute request limit shared by all hook processes** — introduces `OMC_JEV_ENDPOINT` configuration
- **feat(jev): calibrated five-level effort for model-routing** — improved model selection for specialized tasks
- **feat(jev): opt-in actions on advisory Jev points** — introduces `OMC_JEV_SLOP_WARNING_APPLY`, `OMC_JEV_LEARNER_EXTRACTION_APPLY`, `OMC_JEV_SIMPLIFIER_TRIGGER_APPLY` environment variables
- **feat(jev): opt-in routing hints for large mechanical work** — enhanced guidance for model selection
- **feat(jev): opt-in `compaction` point that keeps the conversation verbatim** (#4940)
- **feat(jev): give task-size, skill-trigger, intent and learner-extraction their own default excerpt limits** (#4936)
- **feat(team): agent coordination improvements across worker lifecycle** (#5098, #5065, #5060)
- **feat(hooks): opt-in shell command checks for Bash and PowerShell** — enable with `OMC_SHELL_CHECKS=1`
- **feat(hooks): improved hook timeout handling and event signature improvements**
- **feat(teleport): improved worktree switching with better error handling** (#5048)

### Bug Fixes

- **fix(jev): count concurrent calls against the request cap, stream the 429 body, tidy breaker temp files** (#4916)
- **fix(jev): settle concurrent breaker openers, pass the hook deadline, read a 429 retry time** (#4915)
- **fix(jev): keep the breaker notice for the main thread, not for a subagent hook** (#4913)
- **fix(jev): lengthen hook timeouts for hooks that wait on Jev** (#4961)
- **fix(jev): Stop completion output, Noul probabilities, loop-continuation excerpt, parent-message notices** (#4923)
- **fix(jev): ask model-routing for the cheapest model that does the work well** (#4886)
- **fix(jev): fixes to the context-pruning answer gate, staleness mapping and active-mode answers** (#4807, #4808, #4809, #4818)
- **fix(team): let the recovery owner end a side-effect-free recovery past the client deadline** (#5110)
- **fix(team): stop typing into a worker pane after its provider has exited** (#5065)
- **fix(team): resolve the PATHEXT candidate for Windows providers** (#4741)
- **fix(team): improve agent failure handling across worker lifecycle** (#4831)
- **fix(shell-checks): count a bash that exits before reading the command as bash-failure** (#4958)
- **fix(teleport): skip the dependency step when the new worktree has no package.json** (#4919)
- **fix(teleport): exit 1 on failure and print the error with --json** (#5048)
- **fix(tmux): pass -u so parsed format output survives a non-UTF-8 locale** (#5059)
- **fix(hooks): spawn plugin hooks without a shell on Windows** (d605bce)
- **fix(hooks): stop flagging a run that is awaiting confirmation as crashed** (#4799)
- **fix(hooks): keep the plugin and standalone helper copies identical** (#4784)
- **fix(mcp): restore the profile's own .claude.json for CLAUDE_CONFIG_DIR** (#4890)
- **fix(cli): keep unmanaged keys when config commands rewrite `.omc-config.json`** (#4843)
- **fix(hud): hide the console window for the Windows npm-root fallback** (#4847)
- **fix(session-end): derive the foreground budget and recover orphaned claims** (#4845)
- **fix(checkpoint): keep tracked files that match an ignore rule in snapshots** (#4904)
- **fix(mcp-registry): do not write type field to Codex config** (#4903)
- **fix(inventory): ensure inventory graph consistency** (#4830)
- **fix(types): add TypeScript declarations for hook-command-normalizer module** (e1ec999)
- **fix(types): add TypeScript declarations for all public modules**
- **fix: `isCmuxSurfaceTarget` no longer misclassifies herdr pane ids** (#4817)
- **fix(docs): add Windows Node.js version note for provider spawns** (#4881)

### Test Improvements

- **test(jev): make the #5078 regression cases assert unconditionally** (#5090)
- **test(jev): measure linearity instead of a 50 ms wall-clock budget in the million-slash guard** (#5116)
- **test(hud): stop two Keychain-dependent tests from failing on macOS** (#5088)
- **test(team): add opt-in real-tmux smoke test for the worker lifecycle** (#5060)
- **test(team): add a pane frame corpus and pin the current classifier outputs** (#5066)
- **test(team): keep the recorder's PATH stub an ES module under any parent package.json** (#5096)
- **test(team): fix the Windows planted-git test and expose the libuv cwd-search gap** (#4739)
- **test(playbooks): give every checker fixture an empty user config** (#5030)
- **test(lint): give the --write inventory round trip the same 120s budget as its siblings** (#5101)
- **test(hud): improve path-handling and encoding tests across platforms**
- **test(jev): restore vi.waitFor replacement polling utility in Jev integration tests**
- **test: set TMPDIR for grok/muse env vars test with Windows platform**

### Other Changes

- **chore(inventory): regenerate inventory graph** (multiple updates)
- **chore(sync): synchronization improvements** (#4907, #4905, #4903)
- **ci: authorize and repin generated artifacts** (#5026, #5020, #4998)
- **docs: improve feature documentation across all modules**

### Stats

- **92+ PRs merged** | **25 new features** | **92 bug fixes** | **12 test improvements** | **9 other changes**

---

# oh-my-claudecode v5.8.4: Hooks improvements, Jev enhancements, Teleport fix

## Release Notes

v5.8.4 is a patch release that adds opt-in shell command checks, improves Jev model routing, fixes worktree teleport for projects without package.json, and hardens Windows plugin hook spawning.

### Features

- **feat(hooks): opt-in shell command checks for Bash and PowerShell** (#4925) — enable with `OMC_SHELL_CHECKS=1`
- **feat(jev): let a use marker pin the model and effort of a model-routing call** (#4924)

### Bug Fixes

- **fix(jev): Stop completion output, Noul probabilities, loop-continuation excerpt, parent-message notices** (#4923)
- **fix(teleport): skip the dependency step when the new worktree has no package.json** (#4919)
- **fix(types): add TypeScript declarations for hook-command-normalizer module** (e1ec999)
- **fix(hooks): spawn plugin hooks without a shell on Windows** (d605bce)

### Stats

- **5 PRs merged** | **2 new features** | **4 bug fixes** | **0 security/hardening improvements** | **0 other changes**

---

# oh-my-claudecode v5.8.3: Bug Fixes

## Release Notes

Release with **2 bug fixes**, **6 other changes** across **8 merged PRs**.

### Highlights

- **fix(checkpoint): keep tracked files that match an ignore rule in snapshots** (#4904)
- **fix(mcp-registry): do not write type field to Codex config (fixes #4899)** (#4903)

### Bug Fixes

- **fix(checkpoint): keep tracked files that match an ignore rule in snapshots** (#4904)
- **fix(mcp-registry): do not write type field to Codex config (fixes #4899)** (#4903)

### Other Changes

- **ci: repin sync PR #4907 authorization to signed head 11190730**
- **chore(sync): leave base-owned authorization file to dev**
- **ci: repin sync PR #4907 authorization to 672baa2c**
- **ci: retrigger checks after authorization PR merge**
- **ci: authorize generated artifacts for sync PR #4907 at edc27e05e**
- **chore(inventory): regenerate after #4903** (#4905)

### Stats

- **8 PRs merged** | **0 new features** | **2 bug fixes** | **0 security/hardening improvements** | **6 other changes**

# oh-my-claudecode v5.8.2: Restore dev fixes, ralph closeout fixes, LSP Windows support

## Release Notes

v5.8.2 is a patch release that restores important dev-branch fixes that were inadvertently reverted in the v5.8.0 sync, adds ralph closeout Codex findings fixes, and improves LSP devcontainer URI mapping on Windows hosts.

### Bug Fixes

- **fix(mcp): restore the profile's own .claude.json for CLAUDE_CONFIG_DIR** (#4890)
- **fix: restore dev fixes reverted by the v5.8.0 main→dev sync** (#4893)
- **fix: address ralph closeout Codex findings** (#4896)
- **fix(lsp): map devcontainer URIs and labels on a Windows host** (#4897)

### Stats

- **4 PRs merged** | **0 new features** | **4 bug fixes** | **0 test improvements** | **0 chore**

---

# oh-my-claudecode v5.8.1: Skills polish, jev model-routing question wording, Windows docs

## Release Notes

v5.8.1 is a patch release that includes skills polish, improved jev model-routing question wording, and additional documentation for Windows Node.js version support.

### Bug Fixes

- **fix(skills): skills polish** (#4854)
- **fix(jev): ask model-routing for the cheapest model that does the work well** (#4886)
- **fix(docs): add Windows Node.js version note for provider spawns** (#4881)

### Stats

- **3 PRs merged** | **0 new features** | **3 bug fixes** | **0 test improvements** | **0 chore**

---

# oh-my-claudecode v5.8.0: Jev effort routing, pstack skill suites, team bridge removal

## Release Notes

v5.8.0 is the first release of the 5.8 series. It removes the unused `oh-my-claude-sisyphus/team` MCP bridge, which is a breaking change. It also adds calibrated Jev effort routing and brings in the pstack skill suites, along with a set of ralph, hook, session-end and Windows fixes. **Note:** v5.7.31 was tagged but never published, so this release follows v5.7.30.

### ⚠️ Breaking Changes

- **Removed the team MCP bridge** (#4788). The `oh-my-claude-sisyphus/team` package export and its MCP server bridge are gone, because nothing spawned them. Use the `team` skill or the `omc team` command surface instead.

### Features

- **feat(jev): calibrated five-level effort for model-routing** (#4850), building on **model-routing choosing subagent effort** (#4810) and **an effort range in model-routing** (#4820)
- **feat(skills): pstack suites**: PR-care (#4579), panel/generator/utility (#4589), principles and benchmark-checklist (#4592), review-and-climb, statechart (TLA+ model checking) and ketchup-video (#4840), plus pstack wording-drift syncs (#4841, #4849)
- **feat(core): pstack-inspired mechanisms**: watch-pr policy, verification ledger, playbook checker and credits registry (#4578)

### Bug Fixes

- **fix(session-end): derive the foreground budget and recover orphaned claims** (#4845)
- **fix(cli): keep unmanaged keys when config commands rewrite `.omc-config.json`** (#4843)
- **fix(verification): run the epic closure verifier on Windows** (#4848)
- **fix(hud): hide the console window for the Windows npm-root fallback** (#4847)
- **fix(ralph): more accurate feedback signatures for pytest and vitest output** (#4800, #4801, #4802, #4819)
- **fix(jev): fixes to the context-pruning answer gate, staleness mapping and active-mode answers** (#4807, #4808, #4809, #4818)
- **fix(hooks): stop flagging a run that is awaiting confirmation as crashed** (#4799), and keep the plugin and standalone helper copies identical (#4784)
- **fix: `isCmuxSurfaceTarget` no longer misclassifies herdr pane ids** (#4817)

# oh-my-claudecode v5.7.30: Fix Windows executable search in project folder

## Release Notes

This release fixes a security issue where omc processes on Windows could inadvertently run executables planted in the project folder.

### Bug Fixes

- **fix: stop omc processes on Windows from running executables planted in the project folder** (#4768)

### Stats

- **1 PR merged** | **0 new features** | **1 bug fix** | **0 test improvements** | **0 chore**

---

# oh-my-claudecode v5.7.29: Windows provider resolution and state-lock contention fixes

## Release Notes

This release resolves Windows-specific provider resolution issues for both npm-installed and planted-cwd binaries, fixes state-lock contention from early probe attempts, and improves SessionEnd action claim and manifest handling. Note: v5.7.28 was cut from the wrong branch (main instead of dev) and contained only a version bump with no functionality changes; it was not published to npm or GitHub releases. This release incorporates all intended fixes from the 5.7.27→5.7.28→5.7.29 sequence.

### Bug Fixes

- **fix(team): resolve the PATHEXT candidate for Windows providers** (#4726 follow-up, #4741)
- **fix: prevent Windows where command from searching cwd** (#4728) (#4734)
- **fix: state-lock owner probe outside BEGIN IMMEDIATE to avoid contention** (#4727) (#4736)
- **fix(lib): retry an early SQLITE_BUSY from state-lock database setup** (#4717)
- **fix(utils): use BigInt inodes for NTFS compatibility** (#4719)
- **fix(hooks): retry owner-fenced SessionEnd manifest writes on revision drift** (#4721)
- **fix(ralph): release undoes SessionEnd action claims that never started** (#4723)
- **chore: remove src modules no runtime entry point reaches**

### Test Improvements

- **test(team): fix the #4726 Windows planted-git test and expose the libuv cwd-search gap** (#4746) (#4739)

### Stats

- **10 PRs merged** | **0 new features** | **8 bug fixes** | **1 test improvement** | **1 chore**

---

# oh-my-claudecode v5.7.27: SQLITE_BUSY retry, BigInt file identities, and SessionEnd manifest drift handling

## Release Notes

This release introduces compatibility improvements for NTFS file systems with BigInt inode support, adds retry logic for early SQLITE_BUSY errors during state-lock setup, and improves SessionEnd action claim handling to prevent zombie claims. Thanks to the maintainers for #4717, #4719, #4721, and #4723.

### Bug Fixes

- **fix(lib): retry an early SQLITE_BUSY from state-lock database setup** (#4717)
- **fix(utils): use BigInt inodes for NTFS compatibility** (#4719)
- **fix(hooks): retry owner-fenced SessionEnd manifest writes on revision drift** (#4721)
- **fix(ralph): release undoes SessionEnd action claims that never started** (#4723)

### Stats

- **4 PRs merged** | **0 new features** | **4 bug fixes**

---

# oh-my-claudecode v5.7.26: Keep project memory and workflow routing current

## Release Notes

This release keeps project-memory hot paths aligned with the files users are working on and stops retired workflow names from being recommended or routed at runtime. Thanks to @iyoda for #4698 and #4699.

### Bug Fixes

- **fix(project-memory): make hot paths follow current work** (#4698; @iyoda)
- **fix(workflows): drop retired ultraqa, omc-teams, and ultrawork names that still route** (#4699; @iyoda)

### Stats

- **2 PRs merged** | **0 new features** | **2 bug fixes**

---

# oh-my-claudecode v5.7.25: Protect sensitive repository paths and credential files

## Release Notes

This release closes case-insensitive bypasses in sensitive repository path protection and prevents safe-read inspection from auto-approving private-key and credential files. Thanks to @LukeTheoJohnson for #4693.

### Security Fixes

- **fix(permission-handler): match sensitive repo paths case-insensitively** (#4693; @LukeTheoJohnson)
- **fix(permission-handler): treat private-key and credential files as sensitive** (#4694)

### Stats

- **2 PRs merged** | **0 new features** | **2 security fixes**

---

# oh-my-claudecode v5.7.24: Route factory CI failures to the shipped debug skill

## Release Notes

This release routes factory CI failures to the shipped `debug` skill and migrates legacy full-template diagnose routes when they are read. Thanks to @RobinNorberg for #4677.

### Bug Fixes

- **fix(factory): route CI failures to the shipped debug skill and migrate legacy full-template diagnose routes on read** (#4677; fixes #4676; @RobinNorberg)

### Stats

- **1 PR merged** | **0 new features** | **1 bug fix**

---

# oh-my-claudecode v5.7.21: Clearer state output and restored team missions

## Release Notes

This release bounds `state_clear` diagnostics, removes invalid agent frontmatter that caused startup warnings, and restores team mission discovery when no session snapshot exists. Thanks to @iyoda for #4654, #4657, #4661, and #4662; #4654 was reported by @conarti and #4657 by @fvegiard.

### Bug Fixes

- **fix(state): limit `state_clear` missing-state path output to the requested session, or cap checked paths with an `and N more` count** (#4654, fixes #4651; reported by @conarti)
- **fix(agents): drop the unrecognized top-level `level` frontmatter key to prevent Claude Code startup warnings** (#4657, fixes #4656; reported by @fvegiard)
- **fix(hud/cli): show team missions when no session mission snapshot exists and expire completed missions in that team-only view** (#4661, #4662; @iyoda)

### Other Changes

- **chore(sync): merge main's v5.7.20 release into dev** (#4658)
- **ci: authorize and refresh generated artifacts for main-to-dev sync PR #4658** (#4659, #4660, #4663)

### Stats

- **8 PRs merged** | **0 new features** | **4 bug fixes** | **0 performance improvements** | **4 other changes**

---

# oh-my-claudecode v5.7.20: Mission board sessions and reliable run closeouts

## Release Notes

This release makes persisted missions visible in the mission board, improves run-ledger start and resumed-run closeout tracking, and clarifies Windows release-boundary and state-migration failures. Thanks to @Jack11111eee for #4649 (first contribution), @LukeTheoJohnson for #4645 and #4646, @iyoda for #4641 and #4647, and @Yeachan-Heo for #4642 and #4650.

### New Features

- **feat(hud/cli): show persisted missions across the newest sessions by default and add `-s/--session` for an explicit session** (#4649, fixes #4648; @Jack11111eee, first contribution)

### Bug Fixes

- **fix(runs-ledger): record start edges for session-scoped runs and report unattended runs ended without a notepad closeout** (#4646; @LukeTheoJohnson)
- **fix(runs-ledger): bound a resumed run's closeout by its latest unmatched start edge, so a pre-resume notepad write no longer counts** (#4650; @Yeachan-Heo)
- **fix(release): run release-boundary checks when invoked through a Windows path** (#4645; @LukeTheoJohnson)
- **fix(state): report the specific Git metadata refusal before a generic failed-probe refusal in `state_migrate_non_git`** (#4642; @Yeachan-Heo)

### Other Changes

- **test(team): make the activation-gate and critic-verdict tests independent of the host environment** (#4641; @iyoda)
- **test(npm-package): allow the clean-tarball install test up to 120 seconds** (#4647; @iyoda)
- **chore(sync): merge main's v5.7.19 release into dev** (#4639)
- **ci: authorize generated artifacts for main-to-dev sync PR #4639** (#4640)

### Stats

- **9 PRs merged** | **1 new feature** | **4 bug fixes** | **0 security/hardening improvements** | **4 other changes**

---

# oh-my-claudecode v5.7.19: Faster reconciliation and safer reinstalls

## Release Notes

This release makes interactive updates more reliable on slow-I/O hosts, repairs reinstalls when a hook library is a dangling symlink, and reduces unnecessary work during successful update reconciliation. Thanks to @kaneyxx for #4629 and the #4630 report, and to @iyoda for #4631.

### Bug Fixes

- **fix(update): wait up to 600 seconds for interactive update reconciliation while keeping silent auto-updates bounded to 60 seconds, and name the recovery command on timeout** (#4629, fixes #4628; @kaneyxx)
- **fix(installer): replace dangling `hooks/lib/stdin.mjs` symlinks before copying so reinstalls recover hook imports** (#4631, @iyoda)

### Performance Improvements

- **perf(update): sync the plugin payload once per target during reconciliation, cutting measured reconcile time by about 67%** (#4634, fixes #4630; reported by @kaneyxx)

### Other Changes

- **ci: authorize generated files for sync PR #4632 during the superseded v5.7.18 sync attempt** (#4633)
- **chore(sync): merge main's v5.7.18 release into dev** (#4635)
- **ci: authorize generated artifacts for sync PR #4635** (#4636)

### Stats

- **6 PRs merged** | **0 new features** | **2 bug fixes** | **1 performance improvement** | **0 security/hardening improvements** | **3 other changes**

---

# oh-my-claudecode v5.7.18: Keep macOS team workers logged in

## Release Notes

This release preserves Claude Code's macOS keychain OAuth login for team workers by passing `USER` through the POSIX provider environment, preventing workers from starting logged out and being retired with `startup_dispatch_failed`. Thanks to @iyoda for #4625.

### Bug Fixes

- **fix(team): pass `USER` through the POSIX provider environment so macOS workers retain their Claude login** (#4625, @iyoda)

### Other Changes

- **chore(sync): merge main's v5.7.17 release into dev** (#4623)
- **ci: authorize generated artifacts for the v5.7.17 main-to-dev sync** (#4624)

### Stats

- **3 PRs merged** | **0 new features** | **1 bug fix** | **0 security/hardening improvements** | **2 other changes**

---

# oh-my-claudecode v5.7.16: Clearer change summaries and more reliable team startup

## Release Notes

This release preserves the first Git status entry's path in subagent file-change summaries, reports modify/delete paths in team rebase conflict messages, and detects Claude's directory-trust question when it wraps in narrow panes, so workers no longer exit on first launch. Thanks to @rudycelekli for #4607 and #4608, and @iyoda for #4611, which addresses the same symptom as #4123.

### Bug Fixes

- **fix(omc-orchestrator): keep the first git status entry's path intact in the subagent FILE CHANGES SUMMARY** (#4607, @rudycelekli)
- **fix(team): report modify/delete paths in rebase conflict messages** (#4608, @rudycelekli)
- **fix(team): detect Claude's directory-trust dialog when its question wraps in narrow panes** (#4611, fixes #4123; @iyoda)

### Other Changes

- **chore(sync): merge the v5.7.15 main release into dev** (#4609)
- **ci: authorize generated artifacts for the v5.7.15 main-to-dev sync** (#4610)

### Stats

- **5 PRs merged** | **0 new features** | **3 bug fixes** | **0 security/hardening improvements** | **2 other changes**

---

# oh-my-claudecode v5.7.15: More reliable timeouts and clearer token counts

## Release Notes

This release stops truncating whole-integer timeout settings in persistent mode and the pre-tool advisory cooldown, displays near-million HUD token counts in millions, and accepts GitHub and GitLab pull request `.diff` and `.patch` URLs. Thanks to @rudycelekli for #4599, #4600, #4601, and #4604.

### Bug Fixes

- **fix(persistent-mode): stop truncating OMC_PERSISTENT_MODE_TIMEOUT_MS** (#4599, @rudycelekli)
- **fix(pre-tool-enforcer): stop truncating OMC_PRE_TOOL_ADVISORY_COOLDOWN_MS** (#4600, @rudycelekli)
- **fix(hud): show token counts that round up to 1000k in millions** (#4601, @rudycelekli)
- **fix(teleport): read pull request patch and diff URLs** (#4604, @rudycelekli)

### Other Changes

- **chore(sync): merge the v5.7.14 main release into dev** (#4596)
- **ci: authorize generated artifacts for the v5.7.14 main-to-dev sync** (#4597)

### Stats

- **6 PRs merged** | **0 new features** | **4 bug fixes** | **0 security/hardening improvements** | **2 other changes**

---

# oh-my-claudecode v5.7.14: More reliable Stop hooks and leaner team handling

## Release Notes

This release fixes Stop-hook shadow resolver cleanup and removes the unwired team-dispatch implementation. Thanks to @iyoda for #4581 and to @rolldav for reporting #4575.

### Bug Fixes

- **fix: detach shadow Jev resolver for Stop hooks** (#4580, fixes #4575; reported by @rolldav)

### Other Changes

- **chore(hooks): remove unwired team-dispatch hook and generated artifacts** (#4581, supersedes #4566; @iyoda)
- **ci: authorize generated artifacts for the team-dispatch removal** (#4577, #4582, #4587)
- **chore(sync): merge the v5.7.13 main release into dev** (#4590)
- **ci: authorize generated artifacts for the v5.7.13 main-to-dev sync** (#4591)

---

# oh-my-claudecode v5.7.13: More reliable keyword prompts and team handling

## Release Notes

This release preserves explicit keyword invocations in reference prompts, keeps help requests informational across more prompt shapes, and corrects team and notification environment handling. Thanks to @rudycelekli and @iyoda for their fixes, and to @rolldav for reporting #4550.

### Bug Fixes

- **fix: preserve explicit keyword invocation in reference prompts** (#4551, fixes #4550; reported by @rolldav)
- **fix: resolve #4551 regressions in keyword-detector** (#4553)
- **fix(keyword-detector): keep leading help requests informational in two more shapes** (#4564)
- **fix(notifications): stop truncating OMC_NOTIFY_TMUX_TAIL_LINES** (#4556, @rudycelekli)
- **fix(team-dispatch): stop truncating cooldown environment values** (#4557, @rudycelekli)
- **fix(team): read the start-submit timeout as a whole integer** (#4558, @rudycelekli)
- **fix(team): point the pane-ready timeout hint at OMC_TEAM_READY_TIMEOUT_MS** (#4568, @iyoda)

### Other Changes

- **test: stabilize concurrent workflow-profile stops** (#4561, fixes #4560)
- **ci: authorize generated artifacts during an earlier v5.7.12 main-to-dev sync attempt** (#4563, #4565, #4567)
- **chore(sync): merge the v5.7.12 main release into dev** (#4569)
- **ci: authorize and refresh generated artifacts for the v5.7.12 main-to-dev sync** (#4570, #4573, #4574)

### Stats

- **15 merged PRs** | **7 bug fixes** | **8 other changes**

---

# oh-my-claudecode v5.7.12: More reliable URL and timeout handling

## Release Notes

This release improves parsing of provider and issue URLs ending in slashes or sub-pages, hardens environment-based timeout handling, and preserves tmux pane IDs when session names contain spaces. Thanks to @rudycelekli for contributions to #4542, #4543, #4544, #4545, #4546, #4547, and #4549.

### Bug Fixes

- **fix(teleport): read PR and issue URLs with a trailing slash or sub-page** (#4542, @rudycelekli)
- **fix(lsp): read whole-integer timeouts from the environment** (#4543, @rudycelekli)
- **fix(rate-limit-wait): keep pane IDs for tmux sessions with spaces** (#4544, @rudycelekli)
- **fix(team): read the shell-ready timeout as a whole integer** (#4545, @rudycelekli)
- **fix(team): read launch-ack timeouts as whole integers** (#4546, @rudycelekli)
- **fix(team): read the worker-ready timeout as a whole integer** (#4547, @rudycelekli)
- **fix(providers): parse remote URLs that end in a slash** (#4549, @rudycelekli)

### Other Changes

- **chore(sync): merge main's v5.7.11 release into dev** (#4540)
- **ci: authorize generated artifacts for sync PR #4540** (#4541)
- **ci: authorize generated artifacts for an earlier main-to-dev sync attempt** (#4539)

---

# oh-my-claudecode v5.7.10: Fail-closed Ralph PRD verification

## Release Notes

This release makes `omc ralph verify` fail closed when an existing PRD is invalid or unreadable, instead of incorrectly reporting that no feedback commands exist. Thanks to Get-bot for reporting #4526.

### Bug Fixes

- **fix(ralph): fail closed for invalid PRDs** (#4527, fixes #4526; reported by Get-bot)

### Other Changes

- **chore(sync): merge the v5.7.9 main release into dev** (#4524)
- **ci: authorize generated artifacts for sync PR #4524** (#4525)

---

# oh-my-claudecode v5.7.9: Safer Windows startup, Codex TOML output, and aligned Jev timeouts

## Release Notes

This release fixes Windows startup trust-prompt handling, escaping unpaired surrogates in Codex MCP TOML output, and aligning Jev active parent timeouts with resolver behavior. Thanks to @rudycelekli and @alw51307 for their contributions.

### Bug Fixes

- **fix(team): guard Windows startup trust prompts** (#4502)
- **fix(mcp-registry): escape unpaired surrogates in Codex TOML output** (#4512, @rudycelekli)
- **fix(jev): align active parent timeout with resolver** (#4515, @alw51307)

### Other Changes

- **chore(sync): merge v5.7.8 main release into dev and rebuild the inventory** (#4519)
- **ci: authorize generated artifacts for the v5.7.8 main-to-dev sync** (#4520)

---

# oh-my-claudecode v5.7.8: More reliable Windows workers and configuration handling

## Release Notes

This release improves native Windows worker supervision, JSON and JSONC parsing, numeric configuration validation, think-mode matching, diagnostic environment handling, and prerelease update ordering. Thanks to @rudycelekli for contributions to #4493, #4494, #4497, #4499, #4508, #4510, and #4511.

### Bug Fixes

- **fix(team): repair native Windows worker supervision and startup** (#4479, fixes #4386)
- **fix(team): fit the source-bound Windows supervisor invocation and reject unresolved provider executables** (#4479)
- **fix(team): submit tmux startup inboxes and shorten only overflowing Windows notifications** (#4479)
- **fix(team): recognize Codex folder-trust prompts without sending task text or granting persistent trust** (#4479)
- **fix(jsonc): accept a leading UTF-8 BOM in JSONC configuration files** (#4494)
- **fix(notifications): reject non-positive reply polling intervals and rate limits** (#4497)
- **fix(json): accept a leading UTF-8 BOM in hand-authored JSON files** (#4499)
- **fix(think-mode): match multilingual think keywords as whole words** (#4493)
- **fix(debug): read `OMC_DEBUG` through one shared convention** (#4508)
- **fix(host-load-gate): reject malformed thresholds instead of silently truncating them** (#4510)
- **fix(version): rank prereleases below their corresponding release** (#4511)

### Other Changes

- **test(ci): make SessionStart timing tests deterministic** (#4514)
- **ci:** canonicalize generated-artifact authorization timestamps and refresh authorization entries for release and sync PRs (#4480, #4504, #4507, #4509)
- **chore(inventory): rebuild generated artifacts and inventory during the v5.7.7 main-to-dev sync** (#4506)

---

# oh-my-claudecode v5.7.7: Codex hook compatibility and safer HUD loading

## Release Notes

This release includes fixes for Codex hook output, HUD fallback security and reliability, configuration parsing, team shutdown validation, and plugin-only bootstrap.

### Bug Fixes

- **fix(hooks): emit Codex-compatible PreToolUse output** (#4489, fixes #4488)
- **fix(hud): restrict npm fallback to the global prefix** (#4471, #4472)
- **fix(hooks): fall back from blank shell config directory overrides** (#4474)
- **fix(hooks): honor trailing commas in agent model JSONC** (#4473)
- **fix(installer): recognize quoted Codex MCP keys** (#4469)
- **fix(hud): report cached HUD load failures** (#4468)
- **fix(skills): align argument hints with behavior** (#4465)
- **fix(team): validate shutdown acknowledgements before consuming them** (#4462)
- **fix(ultragoal): allow plugin-only bootstrap commands** (#4459)

### Other Changes

- **test(ci): make timing regression tests deterministic** (#4464)
- **ci: canonicalize generated-artifact authorization expiry timestamps** (#4484)
- **ci: sync the v5.7.6 main release back into dev** (#4485)
- **chore(inventory): regenerate the inventory graph** (#4486)

---
# oh-my-claudecode v5.7.6: Fix plugin-mode HUD loading and tighten input validation

## Release Notes

Hotfix for v5.7.5: the plugin HUD no longer imports Zod from the plugin cache, where `node_modules` is unavailable. This release also fixes HUD estimates, frontmatter handling, command parsing, and numeric option validation.

### Bug Fixes

- **fix(hud): remove the runtime Zod dependency from plugin security config** (#4454, PR #4455)
- **fix(hud): exclude local API request records from the payload estimate** (#4437)
- **fix(featured-contributors): reject invalid `--min-stars` values** (#4439)
- **fix(session-end): prevent `OMC_DAILY_CHAIN_LIMIT` from flooring to zero** (#4440)
- **fix(autoresearch): reject invalid `--max-waves` and `--poll-interval` values** (#4441)
- **fix(team): reject non-integer numeric CLI flag values** (#4442)
- **fix(auto-slash-command): keep the plugin namespace when parsing slash commands** (#4450)
- **fix(agents): read frontmatter by line-anchored delimiters, including after a BOM** (#4451)
- **fix(autoresearch): accept a leading UTF-8 BOM in `sandbox.md` frontmatter** (#4452)

### Other Changes

- **ci:** refresh generated-artifact authorizations and inventory metadata for the main-to-dev sync (#4444, #4445, #4449, #4453)

---

# oh-my-claudecode v5.7.5: More reliable frontmatter, glob matching, and worker startup

## Release Notes

Release with **1 new feature**, **22 bug fixes**, **1 CI improvement**, and **1 retired-tools removal** across **25 merged PRs**.

### Highlights

- **feat(installer): add `claudeMdEnabled` opt-out for the global CLAUDE.md** (#4383)
- **fix(frontmatter): handle CRLF, BOMs, YAML block scalars, and quoted values across files** (#4392, #4393, #4402, #4405, #4406, #4407, #4408, #4410, #4411)
- **fix: match configured globs literally and stabilize team worker startup** (#4390, #4403, #4404, #4413, #4416, #4418)

### New Features

- **feat(installer): add `claudeMdEnabled` opt-out for the global CLAUDE.md** (#4383)
  - Lets users leave the global `CLAUDE.md` untouched when configuring the installer.

### Bug Fixes

- **fix(session-start): bound the stabilization helper lifetime and batch the Darwin identity probe** (#4384)
- **fix: ignore malformed context-guard and security configuration values** (#4388, #4389)
- **fix(state-manager): match list and cleanup glob patterns literally** (#4390)
- **fix(learner): parse block-list skill metadata in CRLF files** (#4392)
- **fix(frontmatter): preserve quoted flow values** (#4393)
- **fix(ralph): retain feedback failures when tests log ENOENT** (#4399)
- **fix(commands): parse CRLF frontmatter in command files** (#4402)
- **fix(rules-injector): support `{a,b}` brace alternation in rule globs** (#4403)
- **fix(team): align worker startup ACK and shutdown instructions** (#4404)
- **fix(frontmatter): read YAML block scalars and indented block-list values** (#4405, #4406)
- **fix(rules-injector): ignore trailing YAML comments and preserve quoted hashes in flow values** (#4407)
- **fix(frontmatter): accept a leading UTF-8 BOM in skill, command, rule, and wiki files** (#4408, #4410)
- **fix(cli): reject non-integer values for wait and session options** (#4409)
- **fix(autoresearch): keep quotes inside an unquoted `sandbox.md` value** (#4411)
- **fix(team): stabilize cmux worker startup** (#4413)
- **fix(factcheck): match strict project globs literally** (#4416)
- **fix(doctor): ignore empty `OMC_SKIP_HOOKS` entries** (#4417)
- **fix(learner): match glob triggers literally apart from `*`** (#4418)
- **fix(factory): validate `listen --port` as an integer in 0–65535** (#4420)

### Other Changes

- **test(session-end): stabilize configured process exit on CI** (#4397)
- **chore: remove retired merge-readiness MCP tools and regenerate shipped artifacts** (#4422)
- **ci: refresh inventory baselines and generated-artifact authorizations** (#4423–#4432)

### Stats

- **25 PRs merged** | **1 new feature** | **22 bug fixes** | **1 CI improvement** | **1 retired-tools removal**

---
# oh-my-claudecode v5.7.4: More reliable hooks, team workflows, HUD, and Jev planning

## Release Notes

Release with **1 new feature**, **4 bug fixes**, **1 performance improvement**, and **3 test improvements** across **9 merged PRs**.

### Highlights

- **feat(jev): add OMC_JEV_PLAN_MODE to keep Jev from deciding in plan mode** (#4395)
- **fix(team): quarantine stale Cursor verdicts and retain them on unreadable tasks** (#4380)
- **perf(hooks): launch the file-context injectors only for the tools they act on** (#4373)

### New Features

- **feat(jev): add OMC_JEV_PLAN_MODE to keep Jev from deciding in plan mode** (#4395)

### Performance Improvements

- **perf(hooks): launch the file-context injectors only for the tools they act on** (#4373)
  - File-context injectors now launch only for the tools they act on, reducing hook overhead.

### Bug Fixes

- **fix(plugin-cache): link stale plugin roots only to a real cache directory** (#4375)
- **fix(installer): log CLAUDE.md as already up to date when install leaves it unchanged** (#4377)
- **fix(team): quarantine stale Cursor verdicts and retain them on unreadable tasks** (#4380)
- **fix: scope HUD stdin cache per session using stdin.session_id** (#4398)

### Test Improvements

- **test(run-cjs): blank user-level OMC env in the worker skip-guard hook spawns** (#4376)
- **test(atomic-write): give SQLite contention timing bounds a runner margin** (#4385)
- **test: make shutdown and state-clear race checks environment-independent** (#4379)

### Stats

- **9 PRs merged** | **1 new feature** | **4 bug fixes** | **1 performance improvement** | **3 test improvements**

---
# oh-my-claudecode v5.7.3: Retire agent variant names, parallel consensus reviews

## Release Notes

Release with **2 improvements**, **1 bug fix**, **2 CI improvements** across **5 merged PRs**.

### Highlights

- **fix(#4343): Retire tiered agent variant names — use model parameter instead** (#4345)
- **fix(#4355): Enable parallel Architect/Critic reviews when both are Claude agents** (#4358)
- **fix(#4363): Ralph started through Skill tool now gets state with prd_mode and prd.json** (#4364)

### Changes

- **fix(#4343): Retire tiered agent variant names — use model parameter instead** (#4345)
  - Replaces tier-based agent selection (fast/balanced/strong) with direct `--model` parameter
  - Simplifies agent routing and removes tier-selector complexity

- **fix(#4355): Enable parallel Architect/Critic reviews when both are Claude agents** (#4358)
  - Allows concurrent Architect and Critic consensus reviews for improved workflow efficiency
  - Coordination guarantees remain for non-Claude agent roles

- **fix(#4363): Ralph started through Skill tool now gets state with prd_mode and prd.json** (#4364)
  - Skill tool invocation of ralph now properly receives planning state artifacts
  - Fixes missing PRD state when using the `skill` tool interface

### CI Improvements

- **fix(ci): restore inventory-graph drift baseline on dev** (#4360, #4365)

### Stats

- **5 PRs merged** | **0 new features** | **1 bug fix** | **2 improvements** | **2 CI improvements**

---

# oh-my-claudecode v5.7.2: add Muse and

## Release Notes

Release with **1 new feature**, **3 bug fixes**, **6 other changes** across **10 merged PRs**.

### Highlights

- **feat(ask): add Muse and fix Grok role prompt transport**

### New Features

- **feat(ask): add Muse and fix Grok role prompt transport**

### Bug Fixes

- **fix(inventory): regenerate inventory graph after #4348**
- **fix(test): set TMPDIR for grok/muse env vars test with Windows platform**
- **fix(ask): mirror Muse ask guard in standalone hook and document Muse in README**

### Documentation

- **docs: refresh inventory-graph baseline after features.md changes**
- **docs: complete ultrawork removal from features.md**
- **docs: remove retired ultrawork/web-clone references** (#4343)

### Other Changes

- **chore: rebind PR #4345 authorization to head 6d1e331a**
- **chore: update PR #4345 authorization with final rebuilt head 36b49bd13**
- **ci: rebind PR #4345 authorization to head 494758c7 and merge base 5a394754**
- **ci: rebind PR #4345 authorization for new head commit (r10)**
- **ci: rebind PR #4345 authorization for new head commit**
- **ci: authorize stale tier-selector dist removal for PR #4345**

### Stats

- **10 PRs merged** | **1 new feature** | **3 bug fixes** | **0 security/hardening improvements** | **6 other changes**
