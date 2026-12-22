# oh-my-claudecode v5.29.1: standalone SessionStart fix, whats-new decision ledger and opt-in Hindsight memory tools

## Release Notes

Release with **2 new features** and **1 bug fix** across **2 merged PRs**.

### New Features

- **feat(whats-new): add omc whats-new decision ledger and opt-in session notice** (#5806)
- **feat(tools): add the opt-in Hindsight memory tools** (#5818)

### Bug Fixes

- **fix(installer): SessionStart hook crashed on standalone installs/updates because scripts/lib/beads-detect.mjs was not copied to ~/.claude/hooks/lib (installer manifest fix)**

### Stats

**2 PRs merged** | **2 new features** | **1 bug fix**

# oh-my-claudecode v5.29.0: time envelope, local Jev ONNX server, manual skills, codegraph and archive readers

## Release Notes

Release with **5 new features** and **1 bug fix** across **6 merged PRs**.

### New Features

- **feat: add opt-in time envelope and local jev-onnx server** (#5688)
- **feat(skills): add eight manual-only skills and the beads session hint** (#5773)
- **feat(cli): add omc skill-curator command and learned-skill scan** (#5802)
- **feat(tools): add the opt-in codegraph tool** (#5774)
- **feat(tools): add the opt-in archive_read tool for zip archives** (#5819)

### Bug Fixes

- **fix(jev): mask and bound task, error and learner state; fix subagent claim and lock deadline** (#5718)

### Stats

**6 PRs merged** | **5 new features** | **1 bug fix**

# oh-my-claudecode v5.28.0: root search guard, SSH and LSP clients, voice runner and SQLite worker

## Release Notes

Release with **10 new features**, **3 bug fixes** and **1 documentation update** across **14 merged PRs**.

### New Features

- **feat(skills): add manual bot-webhook-ui skill** (#5789)
- **feat(hooks): add opt-in root search guard for Grep, Glob and Bash** (#5763)
- **feat(lsp): add shared LSP daemon wire protocol, server and client connection** (#5765)
- **feat(tools): add the opt-in github_view tool with a per-credential view cache** (#5771)
- **feat(sandbox): add the local_worktree provider with snapshot, fork, destroy, release and list** (#5780)
- **feat(cli): add omc ssh add, list and remove** (#5796)
- **feat(voice): add text-to-speech engine runner** (#5811)
- **feat(team): refuse recovery spawns of a changed worker binary with worker_binary_attestation_failed** (#5760)
- **feat: add opt-in subagent questions, MCP payload filter, live mission board and desktop tools** (#5805)
- **feat(tools): add the SQLite worker task with node:sqlite and better-sqlite3 engines** (#5809)

### Bug Fixes

- **fix(jev): make the failure-series signature specific for `Exit code N` errors** (#5739)
- **jev-state-mask: mask the -p password of docker/podman/helm/oc login** (#5740)
- **fix(cache-occupancy): bound the life of foreign occupancy records (DRAFT, question to the maintainer)** (#5738)

### Documentation

- **docs(jev): measured recommended value for OMC_JEV_COMPACT_MAX_PARALLEL** (#5352)

### Stats

**14 PRs merged** | **10 new features** | **3 bug fixes** | **1 documentation update**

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

# oh-my-claudecode v5.26.0: Bug Fixes and New Features

## Release Notes

Release with **5 new features** and **13 bug fixes** across **20 merged PRs**.

### Highlights

- **advisor-limit: a missing /proc is 'not recognised' (alive), not 'absent'** (#5754)
- **feat(skills): add manual actions-audit skill** (#5756)
- **feat(sandbox): add the sandbox provider SPI types and request checks** (#5759)
- **feat(effect-accept): add the effect acceptance rules parser** (#5762)
- **feat(effect-journal): add the locked effect journal** (#5761)

### New Features

- **advisor-limit: a missing /proc is 'not recognised' (alive), not 'absent'** (#5754)
- **feat(skills): add manual actions-audit skill** (#5756)
- **feat(sandbox): add the sandbox provider SPI types and request checks** (#5759)
- **feat(effect-accept): add the effect acceptance rules parser** (#5762)
- **feat(effect-journal): add the locked effect journal** (#5761)

### Bug Fixes

- **fix(omc-doctor): set NoDefaultCurrentDirectoryInExePath at the top of scripts/omc-doctor.mjs (inline, no import) and make the guard test notice it** (#5745)
- **fix(omc-doctor): substitute ${CLAUDE_SKILL_DIR} in text printed by `guide`** (#5744)
- **fix(shell-parse): give nested() its own here-document queue** (#5741)
- **provider guard: decode short \u and \U ANSI-C escapes** (#5747)
- **provider instructions: bound a symlinked chain file above the task directory to its own directory** (#5748)
- **fix(provider-task): do not lose result_raw to the opportunistic sweep (DRAFT, ask the maintainer about the cleanup default)** (#5732)
- **provider guard: bound the literal pid of the allowed kill form** (#5749)
- **fix(skills): reopen the ralplan and plan review loops after an Architect BLOCK** (#5519)
- **fix(settings-merge): keep secret-named OMC_* keys out of the --template-out file** (#5753)
- **fix(provider-task): harden the Windows executable search before the sweep spawns git** (#5752)
- **fix(hooks): remove the dead context-percent gate at agent spawn** (#5531)
- **git guardrails: read the script after options that follow -c** (#5735)
- **fix(provider): run untracked files through verifyPath in advisor input** (#5746)

### Tests

- **test(hooks): pin the host contract of the jev-compaction hooks module** (#5766)

### Documentation

- **docs(ci): add native fixtures, quality audit and CI wiring** (#5498)

### Stats

**20 PRs merged** | **5 new features** | **13 bug fixes**
