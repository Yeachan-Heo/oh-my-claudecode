# oh-my-claudecode v5.23.0: block plan-mode turns, account session launcher, the user edits

## Release Notes

Release with **6 new features**, **2 bug fixes** across **8 merged PRs**.

### Highlights

- **feat(hooks): block plan-mode turns that end without a question or a plan** (#5624)
- **feat(provider): account session launcher through the local gateway** (#5638)
- **feat(task-list): the user edits the main task list with omc tasks, and the agent is told of the edit once** (#5656)
- **feat(skills): add explicit-only goal-draft skill and omc goal check** (#5682)
- **feat: add opt-in background-job gate, agent_yield results and ACP client** (#5691)

### New Features

- **feat(hooks): block plan-mode turns that end without a question or a plan** (#5624)
- **feat(provider): account session launcher through the local gateway** (#5638)
- **feat(task-list): the user edits the main task list with omc tasks, and the agent is told of the edit once** (#5656)
- **feat(skills): add explicit-only goal-draft skill and omc goal check** (#5682)
- **feat: add opt-in background-job gate, agent_yield results and ACP client** (#5691)
- **feat: add scripted cron jobs, plan inventory and human-ask graph nodes behind switches** (#5692)

### Bug Fixes

- **fix(jev): close shared-state and budget gaps in the compaction module** (#5710)
- **fix(jev): clamp local server probabilities to 0-1** (#5723)

### Stats

- **8 PRs merged** | **6 new features** | **2 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.22.0: content rules behind, opt-in LSP apply,

## Release Notes

Release with **2 new features**, **3 bug fixes** across **5 merged PRs**.

### Highlights

- **feat(hooks): content rules behind OMC_CONTENT_RULES** (#5621)
- **feat(tools): opt-in LSP apply, tool error trace and binary analysis tools** (#5698)

### New Features

- **feat(hooks): content rules behind OMC_CONTENT_RULES** (#5621)
- **feat(tools): opt-in LSP apply, tool error trace and binary analysis tools** (#5698)

### Bug Fixes

- **fix(jev): mask a secret value on the line after its name and key prefixes behind an underscore** (#5648)
- **fix(git-guard): block omc checkpoint rollback --force and omc undo** (#5649)
- **fix(ralph-gate): keep ultragoal out of the ralplan redirect and keep inline-code anchors** (#5678)

### Stats

- **5 PRs merged** | **2 new features** | **3 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.21.0: notice to send, add co-change, blue-green-deploy, add a local

## Release Notes

Release with **7 new features**, **4 bug fixes** across **12 merged PRs**.

### Highlights

- **feat(task-list): notice to send the plan to task_list on the first multi-step prompt, behind OMC_TASK_LIST_EAGER** (#5653)
- **feat(skills): add co-change, blue-green-deploy and pr-program manual skills and a Feishu reply channel** (#5693)
- **feat(jev): add a local Jev server on loopback for an OpenAI-compatible engine** (#5684)
- **feat(tools): add opt-in artifact publishing tool group** (#5681)
- **feat(provider): account pins, role-based subagent accounts and a fallback profile** (#5696)

### New Features

- **feat(task-list): notice to send the plan to task_list on the first multi-step prompt, behind OMC_TASK_LIST_EAGER** (#5653)
- **feat(skills): add co-change, blue-green-deploy and pr-program manual skills and a Feishu reply channel** (#5693)
- **feat(jev): add a local Jev server on loopback for an OpenAI-compatible engine** (#5684)
- **feat(tools): add opt-in artifact publishing tool group** (#5681)
- **feat(provider): account pins, role-based subagent accounts and a fallback profile** (#5696)
- **feat(plan): attest approved plan versions and warn when they change** (#5680)
- **feat(hooks): Bash intercept rules behind OMC_BASH_INTERCEPT** (#5620)

### Bug Fixes

- **fix(jev): quoted header names in series mask, bounded sent input** (#5703)
- **fix(provider): keep the rescue error line out of the consultation command** (#5699)
- **fix(uninstall): keep helpers and hook files that surviving registrations use** (#5676)
- **fix(run): keep synchronous-git Stop hooks on the killable child path** (#5677)

### Stats

- **12 PRs merged** | **7 new features** | **4 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.20.0: block a subagent's, refuse questions during

## Release Notes

Release with **2 new features** across **2 merged PRs**.

### Highlights

- **feat(subagent-tracker): block a subagent's Stop once while its task list has open tasks** (#5651)
- **feat(ultragoal): refuse questions during a run unless a blocker is recorded** (#5618)

### New Features

- **feat(subagent-tracker): block a subagent's Stop once while its task list has open tasks** (#5651)
- **feat(ultragoal): refuse questions during a run unless a blocker is recorded** (#5618)

### Stats

- **2 PRs merged** | **2 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.19.0: bind reviewer verdicts, account command for, the task list

## Release Notes

Release with **6 new features** across **6 merged PRs**.

### Highlights

- **feat(ultragoal): bind reviewer verdicts to the committed tree for the strict final gate** (#5632)
- **feat(provider): account command for listing, session pins, resets and terminal-only add and remove** (#5640)
- **feat(task-list): the task list tool answers with the list as it stands** (#5643)
- **feat(task-list): remind a Stop with open tasks behind OMC_TASK_LIST_STOP** (#5650)
- **feat(task-list): native start notice names the host task tool; SessionStart records the session model** (#5628)

### New Features

- **feat(ultragoal): bind reviewer verdicts to the committed tree for the strict final gate** (#5632)
- **feat(provider): account command for listing, session pins, resets and terminal-only add and remove** (#5640)
- **feat(task-list): the task list tool answers with the list as it stands** (#5643)
- **feat(task-list): remind a Stop with open tasks behind OMC_TASK_LIST_STOP** (#5650)
- **feat(task-list): native start notice names the host task tool; SessionStart records the session model** (#5628)
- **feat(hooks): add role Bash guard with read-only and verify profiles** (#5619)

### Stats

- **6 PRs merged** | **6 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.18.0: omc tasks starts,, list the workspace, gateway account pool

## Release Notes

Release with **7 new features** across **7 merged PRs**.

### Highlights

- **feat(task-list): omc tasks starts, removes, exports and imports the main list** (#5629)
- **feat(session-start): list the workspace layout in the start context behind a switch** (#5626)
- **feat(provider): gateway account pool behind accountPool.enabled** (#5637)
- **feat(handoff): inject a requested handoff file once after clear** (#5631)
- **feat(subagent-tracker): save the full subagent report and add the agent_result tool** (#5630)

### New Features

- **feat(task-list): omc tasks starts, removes, exports and imports the main list** (#5629)
- **feat(session-start): list the workspace layout in the start context behind a switch** (#5626)
- **feat(provider): gateway account pool behind accountPool.enabled** (#5637)
- **feat(handoff): inject a requested handoff file once after clear** (#5631)
- **feat(subagent-tracker): save the full subagent report and add the agent_result tool** (#5630)
- **feat(session-start): remind of the project plan on startup and clear (opt-in)** (#5625)
- **feat: opt-in guard against writes to generated files** (#5607)

### Stats

- **7 PRs merged** | **7 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.17.0: accounts list in, checkpoint before a, mask credential patterns

## Release Notes

Release with **4 new features** across **4 merged PRs**.

### Highlights

- **feat(provider): accounts list in the profile with strict entry validation** (#5634)
- **feat(jev): checkpoint before a Jev compaction under OMC_JEV_CHECKPOINT** (#5647)
- **feat(hooks): mask credential patterns in tool results behind OMC_REDACT_TOOL_OUTPUT** (#5616)
- **feat(hooks): block main-session writes outside plan roots while planning** (#5606)

### New Features

- **feat(provider): accounts list in the profile with strict entry validation** (#5634)
- **feat(jev): checkpoint before a Jev compaction under OMC_JEV_CHECKPOINT** (#5647)
- **feat(hooks): mask credential patterns in tool results behind OMC_REDACT_TOOL_OUTPUT** (#5616)
- **feat(hooks): block main-session writes outside plan roots while planning** (#5606)

### Stats

- **4 PRs merged** | **4 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.16.0: add OMC_ENABLE_TOOLS opt-in, snapshot dirty worktrees, start the first

## Release Notes

Release with **11 new features**, **2 other changes** across **13 merged PRs**.

### Highlights

- **feat: add OMC_ENABLE_TOOLS opt-in tool groups and shared tool helpers** (#5605)
- **feat(guardrails): snapshot dirty worktrees before destructive git and removals** (#5622)
- **feat(task-list): start the first pending task when no task is in progress** (#5642)
- **feat(provider): classify account responses for the gate** (#5636)
- **feat(provider): account pool core with sticky selection and soft pin** (#5635)

### New Features

- **feat: add OMC_ENABLE_TOOLS opt-in tool groups and shared tool helpers** (#5605)
- **feat(guardrails): snapshot dirty worktrees before destructive git and removals** (#5622)
- **feat(task-list): start the first pending task when no task is in progress** (#5642)
- **feat(provider): classify account responses for the gate** (#5636)
- **feat(provider): account pool core with sticky selection and soft pin** (#5635)
- **feat(model-overlay): add the opt-in model behavior overlay** (#5627)
- **feat(jev): add OMC_JEV_DIAG diagnostic log for resolver requests** (#5646)
- **feat(tools): group search and LSP output by directory and file behind OMC_GROUPED_OUTPUT** (#5615)
- **feat(cli): add omc tasks to show the agent task lists** (#5652)
- **feat(provider): record retry and rate-limit headers of proxy answers** (#5633)
- **feat(persistent-mode): opt-in Stop background-wait release and context output** (#5593)

### Other Changes

- **Gate SubagentStop on a VERDICT field behind OMC_VERDICT_GATE** (#5611)
- **Take graph node route from ROUTE/SCORE output behind OMC_GRAPH_OUTPUT_ROUTE** (#5610)

### Stats

- **13 PRs merged** | **11 new features** | **0 bug fixes** | **0 security/hardening improvements** | **2 other changes**

# oh-my-claudecode v5.15.0: checkpoint stage replaces, read the agent

## Release Notes

Release with **2 new features**, **1 other change** across **3 merged PRs**.

### Highlights

- **feat(jev): checkpoint stage replaces the summary when the text alone is over the threshold** (#5608)
- **feat(task-list): read the agent task list and native tasks in compact, resume and PreToolUse** (#5574)

### New Features

- **feat(jev): checkpoint stage replaces the summary when the text alone is over the threshold** (#5608)
- **feat(task-list): read the agent task list and native tasks in compact, resume and PreToolUse** (#5574)

### Other Changes

- **Read team task claim lease length from OMC_TEAM_TASK_LEASE_MS** (#5609)

### Stats

- **3 PRs merged** | **2 new features** | **0 bug fixes** | **0 security/hardening improvements** | **1 other change**

# oh-my-claudecode v5.14.0: bound scoring requests, skip rule and

## Release Notes

Release with **2 new features** across **2 merged PRs**.

### Highlights

- **feat(jev): bound scoring requests to the Jev window under OMC_JEV_COMPACT_FULL_INPUT=active** (#5594)
- **feat(hooks): skip rule and AGENTS files that Claude Code loads natively** (#5571)

### New Features

- **feat(jev): bound scoring requests to the Jev window under OMC_JEV_COMPACT_FULL_INPUT=active** (#5594)
- **feat(hooks): skip rule and AGENTS files that Claude Code loads natively** (#5571)

### Stats

- **2 PRs merged** | **2 new features** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.13.0: run advisor roles

## Release Notes

Release with **1 new feature** across **1 merged PR**.

### Highlights

- **feat(ask): run advisor roles read-only by default** (#5578)

### New Features

- **feat(ask): run advisor roles read-only by default** (#5578)

### Stats

- **1 PR merged** | **1 new feature** | **0 bug fixes** | **0 security/hardening improvements** | **0 other changes**

# oh-my-claudecode v5.12.0: add the inline, let parallel executors, add tools allowlist

## Release Notes

Release with **7 new features**, **1 security improvement**, **3 bug fixes** across **15 merged PRs**.

### Highlights

- **feat(jev-compaction): add the inline binding row behind a default-off constant** (#5583)
- **feat(agents): let parallel executors hand build and test runs to the parent** (#5579)
- **feat(agents): add tools allowlist to read-only agents** (#5575)
- **feat(ralph): reuse verify results for an unchanged tree behind OMC_RALPH_VERIFY_REUSE** (#5572)
- **feat(subagent-tracker): count subagent transcript tokens at stop** (#5570)
- **fix(security): project omc.jsonc can only tighten user security settings** (#5587)

### New Features

- **feat(jev-compaction): add the inline binding row behind a default-off constant** (#5583)
- **feat(agents): let parallel executors hand build and test runs to the parent** (#5579)
- **feat(agents): add tools allowlist to read-only agents** (#5575)
- **feat(ralph): reuse verify results for an unchanged tree behind OMC_RALPH_VERIFY_REUSE** (#5572)
- **feat(subagent-tracker): count subagent transcript tokens at stop** (#5570)
- **feat(skills): flag suspicious autoresearch iterations** (#5577)
- **feat(jev): trace superseded stop-hook rows behind OMC_JEV_COMPACT_HOOK_ROWS** (#5582)

### Security & Hardening

- **fix(security): project omc.jsonc can only tighten user security settings** (#5587)

### Bug Fixes

- **fix(agents): restore the executor task list step and update prompt budgets** (#5588)
- **fix(tools): report and refuse unsafe ast_grep_replace writes** (#5573)
- **fix(ultragoal): name the status output as the aggregate /goal completion proof** (#5569)

### Refactoring

- **refactor(agents): cap agent prompt size and drop motivational prose** (#5580)
- **refactor(skills): split deep-interview into core and helper files** (#5567)

### Documentation

- **docs(skills): move rarely used omc-doctor and team sections out of SKILL.md** (#5576)
- **docs(skills): add re-review round rules to plan, ralplan and ultragoal** (#5568)

### Stats

- **15 PRs merged** | **7 new features** | **3 bug fixes** | **1 security/hardening improvement** | **0 other changes**
