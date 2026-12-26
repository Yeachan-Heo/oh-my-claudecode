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

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.29.2
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.29.1...v5.29.2

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
