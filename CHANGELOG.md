# oh-my-claudecode v5.30.1: refresh the plugin build with the current source

## Release Notes

Claude Code plugin and marketplace installs now contain the build of the current source. The committed `dist/` and `bridge/` files were still the v5.24.0 build; plugin installs now ship the build of the v5.30.0 source tree.

npm users already had this build: the release workflow has built the npm package from source since #5843.

# oh-my-claudecode v5.30.0: treat Russian questions, register native skills, observe unresolved threads

## Release Notes

Release with **15 new features**, **1 security improvement**, **22 bug fixes**, **7 other changes** across **61 merged PRs**.

### Highlights

- **feat(keyword-detector): treat Russian questions about a mode as informational** (#5234)
- **feat(agents): register native skills in the canonical registry** (#5492)
- **feat(watch-pr): observe unresolved threads and stack priority** (#5493)
- **feat(ledger): add verification receipts and assessment** (#5494)
- **feat(installer): fuse the native installer and package entry** (#5496)
- **fix(security): lowercase /computemetadata in SSRF DANGEROUS_PATHS** (#6238)

### New Features

- **feat(keyword-detector): treat Russian questions about a mode as informational** (#5234)
- **feat(agents): register native skills in the canonical registry** (#5492)
- **feat(watch-pr): observe unresolved threads and stack priority** (#5493)
- **feat(ledger): add verification receipts and assessment** (#5494)
- **feat(skills): fuse the pstack playbook catalog and capability contract** (#5487)
- **feat(session): scope session history to the active workspace** (#5495)
- **feat(installer): fuse the native installer and package entry** (#5496)
- **perf(worktree-paths): skip git probes that no .git entry can answer** (#5510)
- **feat(hooks): budget Bash output by context pressure and deliver Stop context as deltas** (#5974)
- **feat(memory): add memory utility scoring and an external memory provider** (#5980)
- **feat(memory): portable memory bundles with snapshots, imports and folder sync** (#5997)
- **feat(session): bind pull requests to sessions by hand behind OMC_SESSION_PR** (#6020)
- **feat(hooks): keep the last turn as a per-branch note and offer it at start** (#6220)
- **feat(session-search): answer past-session questions in a forked context** (#6222)
- **feat(budget): run cost limit with bundled prices, graph mode and unpriced models** (#6223)

### Security & Hardening

- **fix(security): lowercase /computemetadata in SSRF DANGEROUS_PATHS** (#6238)

### Bug Fixes

- **fix(hooks): run git-guardrails for the PowerShell tool as well** (#5232)
- **fix(ralph): read a reviewer's report that arrives as a hand-back** (#5508)
- **fix(omc-doctor): pin source and require diff confirmation for CLAUDE.md** (#5530)
- **fix(directory-context): do not inject AGENTS.md/README.md from outside cwd** (#5551)
- **fix(hud): add modelBrackets option to disable model brackets** (#6121)
- **fix(notepad): write $ sequences in priority notes literally in the template hook** (#6127)
- **fix(wiki): check the file sources of a page when it is read** (#6219)
- **fix: address Codex review findings from #6229** (#6230)
- **fix(bridge): make standalone v5.29.2 bundles start and catch divergence in CI** (#6231)
- **fix(release): keep the checkout clean and accept the omc-acp bin** (#6235)
- **fix(hooks): skip pressure storage while the secret store is unreadable** (#6236)
- **fix(deck): mask stored value whitespace in the written question** (#6237)
- **fix(mcp): merge non-adjacent Codex mcp_servers .env and .headers subtables** (#6239)
- **fix: hang up failed calls, separate mail replies and bound auto-memory sources** (#6243)
- **fix: keep local edits on prune, mail replies after a restart, and closed connections closed** (#6244)
- **fix: make Teams transcripts, WhatsApp pairing and phone calls work with the real services** (#6245)
- **fix: keep phone calls connected, watch reopened PRs and survive session-file errors** (#6246)
- **fix(team): start detached teams on tmux servers without a current target** (#6044)
- **fix(hooks): apply the ralplan gate for ralph: in the standalone hook template** (#5604)
- **fix(acp): quote Windows adapter command lines for cmd.exe** (#6117)
- **fix: keep unsaved log rows in memory backups and time out stalled channel sends** (#6247)
- **fix(voice): deduplicate redelivered Gather webhooks** (#6248)

### Documentation

- **docs(team): drop claims about behavior that no longer exists** (#5554)
- **docs(skills): note ralplan gate applies only on the TypeScript bridge path** (#5600)
- **docs: link the MarginLab Claude Code tracker without a live badge** (#5601)
- **docs(plan): note ralplan stop-hook state applies to the TypeScript hook path** (#5602)
- **docs(deep-interview): note ralplan gate scope by hook path** (#5603)
- **docs(jev): say the local ONNX models are not validated for the shipped points** (#6129)

### Other Changes

- **chore(team): remove wrappers that live paths replaced** (#5552)
- **chore(team): remove team helpers nothing calls** (#5553)
- **test(hooks): retry parity sandbox cleanup on ENOTEMPTY** (#5597)
- **Keep session data and settings across a preserve-mode relaunch** (#6153)
- **Refuse more destructive git forms and read shell-fed text as commands** (#6154)
- **Wake OpenClaw from the script hooks** (#6157)
- **Add omc sandbox merge to apply a sandbox's change to the main tree** (#6224)

### Stats

- **61 PRs merged** | **15 new features** | **22 bug fixes** | **1 security/hardening improvement** | **7 other changes**

# oh-my-claudecode v5.29.2: add the /cut, add opt-in top-of-mind, recommend a secret

## Release Notes

Release with **57 new features**, **66 bug fixes**, **11 other changes** across **148 merged PRs**.

### Highlights

- **feat: add the /cut message-group command and omc backup commands** (#5685)
- **feat: add opt-in top-of-mind hint, project registers and wiki graph mode** (#5686)
- **feat(doctor): recommend a secret scanner when a repository shows no trace of one** (#5687)
- **feat: add session import, capture-terminal, aside, ui-design-qa and an opt-in star request** (#5695)
- **feat(tools): add oc_path, ip_lookup and graph when conditions (opt-in)** (#5700)

### New Features

- **feat: add the /cut message-group command and omc backup commands** (#5685)
- **feat: add opt-in top-of-mind hint, project registers and wiki graph mode** (#5686)
- **feat(doctor): recommend a secret scanner when a repository shows no trace of one** (#5687)
- **feat: add session import, capture-terminal, aside, ui-design-qa and an opt-in star request** (#5695)
- **feat(tools): add oc_path, ip_lookup and graph when conditions (opt-in)** (#5700)
- **feat: add compress-file skill and batch engine on the Anthropic Message Batches wire** (#5701)
- **feat: add opt-in keep-awake leases for working sessions** (#5704)
- **feat: opt-in report_metric chart, crash journal and planning workflow gates** (#5705)
- **feat(ultragoal): add the extragoal review gate, goal steering and blocker triage** (#5706)
- **feat: add api-design, string-review and refine skills** (#5707)
- **feat: add switch-gated PR evidence upload, herdr bridge and connectors** (#5708)
- **feat(pr-fleet): add the PR fleet registry with round recording, escalation and rearm behind OMC_FLEET** (#5758)
- **feat(voice): add speech text conversion for spoken replies** (#5769)
- **feat(lsp): add LSP daemon discovery, start lock and failure memo** (#5782)
- **feat(cli): add omc sandbox snapshot/fork/destroy/release/list behind OMC_SANDBOX** (#5785)
- **feat(mcp): add the opt-in sandbox tool group** (#5786)
- **feat(lsp): route LSP tools through the shared daemon behind OMC_LSP_DAEMON** (#5787)
- **feat(debug): add debug adapter table and user dap.json loading** (#5788)
- **feat(effect-journal): commit protected effects through a provider command** (#5790)
- **feat(debug): add single debug session with idle timeout and shutdown** (#5792)
- **feat: add opt-in formatter, read dedup, team PR flow and local model service** (#5798)
- **feat(mcp): add the opt-in effect_commit tool and omc effect resolve** (#5799)
- **feat(tools): add the opt-in ssh_exec tool with a host list read on each ListTools request** (#5800)
- **feat(mcp): send tools/list_changed when the ssh host registry changes** (#5804)
- **feat(hooks): run skill curator pass in background at session start** (#5807)
- **feat(skills): add manual skills for QA, repo audits, refactoring, prompt craft and agent reproduction** (#5808)
- **feat(skills): add manual curate-skills skill driving omc skill-curator** (#5812)
- **feat(tools): add the opt-in sqlite_read tool** (#5814)
- **feat(tools): add the opt-in archive_read tool for zip archives** (#5815)
- **feat(notifications): add sendTelegramDocument to upload a file to the Telegram chat** (#5817)
- **feat(tools): add the opt-in telegram_send_file tool** (#5821)
- **feat(wiki): add a memory index on a shared FTS5 store behind OMC_MEMORY_INDEX** (#5864)
- **feat(provider): request router for virtual model ids and OpenAI-compatible batch wire** (#5868)
- **feat: stacked team tasks and remote task runner, with opt-in tool groups** (#5871)
- **feat(tools): custom tool directories, computer-use guard and document_read** (#5872)
- **feat(tools): review findings, loopback tool invoke and local secrets as opt-in tool groups** (#5874)
- **feat(plan): add plan attestation selectors and the plan-attest skill** (#5876)
- **feat: add knowledge quality gates, sparkshell summaries and capture-terminal run mode with the layer 1 base features** (#5877)
- **feat(doc-delivery): choose a document renderer before omc docs export** (#5878)
- **feat(skills): add opt-in debate and hook-author skills with their scripts** (#5879)
- **feat(skills): add manual audit, planning and heap-profile skills on top of the layer-0 skill set** (#5880)
- **feat(skills): add docs-audit and figma skills and doc-sync worktree mode** (#5882)
- **feat: add repo-recap, semantic-grep-install, computer doctor and session stuck** (#5883)
- **feat: add workflow gates, crash journal, metric charts and finalize receipts** (#5893)
- **feat(provider): account sessions through the local gateway, and per-role CLI accounts for team workers** (#5896)
- **feat(wiki): page history, time-aware reads and page lifecycle behind OMC_WIKI_HISTORY** (#5899)
- **feat(hooks): file edit claims give one live owner per file under OMC_FILE_LOCKS** (#5909)
- **feat(tools): omc_info report, text tool-call guard with provider tool shim, animated GIF tools, extension manager** (#5910)
- **feat(tts): add the tts tool with personas and spoken-reply directives** (#5912)
- **feat: record switch help and no-recall, off-record guards, session transcripts as MCP resources** (#5914)
- **feat(operate): drive a Claude session in a tmux pane behind the finalize gate** (#5933)
- **feat(memory): memory write guard and wiki claims behind opt-in switches** (#5936)
- **feat(graph): run command nodes in docker, podman and kubernetes targets** (#5983)
- **feat(tools): add ctx_compress and ctx_stats behind OMC_ENABLE_TOOLS=compress** (#5984)
- **feat(channels): room events, chat attachments, audio transcription and phase reactions** (#5992)
- **feat: onboarding checklist and memory modes for project memory** (#6001)
- **feat(skills): add a manual healthcheck skill for read-only host audits** (#6063)

### Bug Fixes

- **fix(hooks): block git commit --no-verify in git-guardrails when OMC_GIT_GUARDRAILS=1** (#5534)
- **fix(omc-doctor): update CLAUDE.md through setup-claude-md.sh instead of WebFetch overwrite** (#5742)
- **fix(hooks-learner): fix defects in learner hook** (#5835)
- **fix(hooks-project-memory-wiki): fix defects in project memory and wiki** (#5836)
- **fix(hooks-recovery-compaction): fix defects in recovery and compaction** (#5840)
- **fix(hooks-registry-state): fix defects in registry state** (#5842)
- **fix(ci): package freshly built dist/bridge in the release job** (#5843)
- **fix(installer-cli): fix defects in installer MCP sync and launch** (#5844)
- **fix(scripts-jev): fix defects in Jev script channels and session state** (#5845)
- **fix(features): fix defects in rate-limit wait and auto-update** (#5846)
- **fix(team-tmux-panes): fix defects in team tmux panes** (#5847)
- **fix(tools-lsp-artifact): fix defects in LSP and artifact tools** (#5848)
- **fix(tools-python-repl-state): fix defects in Python REPL state** (#5849)
- **fix(notifications): fix defects in notification dispatch and filters** (#5850)
- **fix(team-merge-mailbox): fix defects in team merge and mailbox** (#5851)
- **fix(team-state): fix defects in team state and task claims** (#5852)
- **fix(hooks-autopilot): fix defects in autopilot stage detection** (#5853)
- **fix(hooks-factcheck-permission): fix defects in factcheck and permission** (#5854)
- **fix(provider-runtime): fix defects in provider task worker and proxy** (#5855)
- **fix(scripts-jev-lib): fix defects in Jev helper libraries** (#5856)
- **fix(hooks-session-end-bridge): fix defects in session-end bridge** (#5857)
- **fix(hooks-comment-checker-validators): fix defects in comment checks** (#5858)
- **fix(team-recovery-phases): fix defects in team recovery and routing** (#5859)
- **fix(team-workers): fix defects in team worker launch and model contract** (#5860)
- **fix(hooks-ralph-persistence): fix defects in ralph persistence** (#5861)
- **fix(hooks-subagent-tracker): fix defects in subagent tracker** (#6022)
- **fix(hooks-rules-injector-prompt): fix defects in rules and prompt hooks** (#6024)
- **fix(provider-lib): fix defects in provider advisor, accounts and quota** (#6025)
- **fix(hook-scripts): fix defects in keyword detector and tool loop** (#6026)
- **fix(jev-compaction): follow-ups from the review of merged PRs** (#6027)
- **fix(hooks): follow-ups from the review of merged PRs** (#6029)
- **fix(misc): follow-ups from the review of merged PRs** (#6030)
- **fix(jev-repair): follow-ups from the review of merged PRs** (#6031)
- **fix(agents): follow-ups from the review of merged PRs** (#6032)
- **fix(keyword-detector): follow-ups from the review of merged PRs** (#6033)
- **fix(jev-routing): follow-ups from the review of merged PRs** (#6034)
- **fix(learner): put strict fuzzy matching behind OMC_SKILL_STRICT_FUZZY** (#6035)
- **fix(lib-state-io): fix defects in state I/O, locks and worktree paths** (#6036)
- **fix(km): finish Knowledge Work context follow-ups** (#6037)
- **fix(team): refuse worker spawns without a stored attestation when attestation is on** (#6039)
- **fix(jev): remove the model guard that stops Claude Code from loading the compaction module** (#6040)
- **fix(skill-injector): mark only the skills that reach the context** (#6041)
- **fix(repo-health): key every GH_REPO form by the repository gh resolves** (#6042)
- **fix(skill-curator): roll back failed archive, purge and flag writes** (#6047)
- **fix(provider): keep the record of a newer local service when an older one stops** (#6049)
- **fix(goal-draft): refuse a second Done when section** (#6050)
- **fix(team): check active fence ownership in saveTeamConfig** (#6052)
- **fix(file-lock): reap a lock whose PID now belongs to another process** (#6055)
- **fix(graph): resume a run after a killed atomic write left a rollback link** (#6056)
- **fix(state): anchor state readers and writers at the git root** (#6057)
- **fix(psm): stop writing through pull request links and restore the session registry** (#6062)
- **fix(artifact): guard cron paths with a query or bad escapes and page Cloudflare lookups** (#6064)
- **fix(pr-program): check ignore rules in the state repository and locate skill scripts** (#6065)
- **fix(provider): write subagent role files only when roles are on** (#6066)
- **fix(plan): tell a deleted or unreadable attested plan from a changed one** (#6067)
- **fix(skill-curator): enforce skill locks in standalone installs and through symlinked paths** (#6070)
- **fix(oc-path): read wide YAML maps in linear time** (#6076)
- **fix(git-guardrails): read abbreviated long options and whole-tree pathspecs** (#6077)
- **fix(git-guardrails): read command-line git aliases and config writes** (#6078)
- **fix(jev-mask): mask a quoted private key before the split rule reads its line** (#6080)
- **fix(provider): read the organization policy from the Windows registry** (#6091)
- **fix(git-guard): refuse hook bypass by config, merge, pull, rebase and am** (#6097)
- **fix(effect-accept): guard Monitor calls like Bash** (#6100)
- **fix(team): find pane processes on Windows through Win32_Process** (#6108)
- **fix(process): check start identity before signalling on Windows** (#6109)
- **fix(hooks): deny a changed PreToolUse hook when hooks.json has the command form** (#6131)

### Refactoring

- **refactor: remove the unused local voice library** (#6046)
- **refactor(jev): remove the compaction module** (#6058)

### Other Changes

- **provider guard: canonicalize the path of a new file in file-tool rules** (#5750)
- **git guardrails: skip assignments and ! after { in commandStart** (#5834)
- **feat!: enforcement patterns for process skills, with refine and review-skill prerequisites** (#5865)
- **Deny PowerShell copy and append writes to the effect journal** (#6072)
- **Keep foreign MCP servers and their extra fields during registry sync** (#6073)
- **Detect installed browsers and refuse personal browser profiles** (#6081)
- **Close open review follow-ups in refine, healthcheck and find-simplifications skill texts** (#6084)
- **Accept lock-busy skips in the 20-process herdr seq test** (#6085)
- **Anchor team state at the repository root and start scaled workers in the leader directory** (#6086)
- **Apply the provider command guard to Monitor** (#6090)
- **ci: split the functional test job into two shards** (#6115)

### Stats

- **148 PRs merged** | **57 new features** | **66 bug fixes** | **0 security/hardening improvements** | **11 other changes**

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
