# omc team runtime reference

Detailed `omc team` runtime behavior for the `/team` skill: how CLI workers run, startup evidence timeouts, and team settings with per-role provider routing. `SKILL.md` keeps the workflow; load this file when you need these details.

## How CLI Workers Operate

Tmux CLI workers run in dedicated tmux panes with filesystem access. They are **autonomous executors**, not just analysts:

1. Lead writes task instructions to a prompt file
2. Lead spawns a tmux CLI worker with `working_directory` set to the project root
3. The worker reads files, makes changes, runs commands -- all within the working directory
4. Results/summary are written to an output file
5. Lead reads the output, marks the task complete, and feeds results to dependent tasks

**Key difference from Claude teammates:**

- CLI workers operate via tmux, not Claude Code's tool system
- They cannot use Claude Code's native task-list or team messaging surfaces
- Codex, Gemini, Grok, Antigravity, and Claude CLI workers record the assigned task's terminal state and exit
- Cursor workers stay in the interactive session, wait for mailbox messages, and exit only on an explicit shutdown. Cursor reviewer task transitions stay with the leader
- The lead manages their lifecycle (spawn, monitor, collect results)

### Cursor/Codex startup evidence timeout

The v2 runtime waits up to 30 seconds for current-attempt task/status evidence. If that is absent, a read-only pane activity probe can grant a busy Cursor/Codex worker one additional 30-second evidence window. An idle, dead, or unverified pane gets only the normal 1-second final recheck. The trigger is never resent, and pane activity alone never counts as successful startup. A busy pane that still has no current-attempt evidence fails as `worker_startup_evidence_missing_pane_busy`; every other miss stays `worker_startup_evidence_missing`. That startup failure reads the owned pane once, joins wrapped tmux lines, and keeps one claim-task error line when the capture contains it. The line is not startup evidence, and other misses do not read the pane.

The default busy-worker evidence budget is therefore 60 seconds, plus probe and evidence-read overhead (roughly a minute, not a hard 61-second wall-clock limit). Pane creation, readiness, and cleanup add separate time. Startup is serial, so these waits can accumulate per worker. `OMC_TEAM_ENGAGED_PANE_RECHECK_MS` overrides the additional window in milliseconds; positive values are capped at 120000, while invalid or non-positive values retain the default.

## Configuration

Optional settings live in `.claude/omc.jsonc` (project) or `~/.config/claude-omc/config.jsonc` (user). Project values override user values; `OMC_TEAM_ROLE_OVERRIDES` (env JSON) supersedes both.

```jsonc
{
  "team": {
    "ops": {
      "maxAgents": 20,
      "defaultAgentType": "claude",
      "monitorIntervalMs": 30000,
      "shutdownTimeoutMs": 15000,
      "costMode": "normal",
    },
  },
  "guards": {
    "sentinel": { "enabled": false },
  },
}
```

- **ops.maxAgents** - Worker ceiling for `omc team`: an integer from 1 to 20 (default: 20). Any other value (0, a non-integer, or above 20) keeps 20 and prints a warning on stderr. A start with an explicit worker count above the limit fails before any pane, state or cost reservation is created. Without a count, the start uses 3 workers, or fewer when the limit is below 3.
- **ops.defaultAgentType** - CLI provider when a `/team` invocation does not specify one (`claude` | `codex` | `gemini` | `antigravity` | `grok` | `cursor`, default: `claude`)
- **ops.monitorIntervalMs** - How often the team skill reviews TodoWrite or the active task-list surface (default: 30s)
- **ops.shutdownTimeoutMs** - How long the team skill waits for each native teammate's shutdown response (default: 15s). `omc team shutdown` reads the same key, as an integer from 1 to 600000, and waits one shared period for all its workers: 30s when the key is unset or invalid, and `--timeout-ms` overrides it. The per-teammate wait of the Shutdown Protocol does not apply to `omc team shutdown`.
- **ops.costMode** - `normal` (default) or `downgrade`. `downgrade` makes the team skill use cheaper model tiers for its Claude agents (SKILL.md, Stage Agent Routing). It does not change the models of `omc team` CLI workers.
- **guards.sentinel.enabled** - `true` makes the team skill run `omc factcheck readiness` before it reports success (SKILL.md, Phase 7). Default: `false`.

> **Note:** Native Claude Code teammates do not have a hardcoded model default; each teammate inherits the lead session's configured model unless overridden per role. OMC's legacy CLI workers are separate processes: their provider and model come from OMC's team routing, not native teammate inheritance.
>
> **Nesting (Claude Code 2.1.217+):** Claude teammates are full, independent Claude Code sessions in the session's implicit team (see Phase 5). Do not assume a teammate can or cannot spawn nested subagents: Claude Code 2.1.217–2.1.218 defaulted `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` to 1, while 2.1.219+ defaults to 3, and the current setting controls subagent layers below the main conversation. Plan each teammate as the unit that does the work unless nested delegation is deliberate and supported by the active runtime. OMC CLI workers (`claude`, `codex`, `gemini`, `grok`, `cursor`, and `antigravity` via `ops.defaultAgentType`) are separate processes, not Claude Code subagents, and are unaffected by Claude's subagent depth setting.
>
> **Concurrency:** The OMC team CLI caps worker fan-out at `ops.maxAgents` (default and maximum 20). Claude Code's `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` also defaults to 20, but that limit applies to Agent-spawned subagents; Claude Code documents agent-team teammates as following their own limits. Do not treat the two values as a shared cap or assume a full-size OMC team leaves exactly zero headroom for ordinary subagents; size OMC teams conservatively when the lead also needs Agent-spawned work.

## Per-Role Provider & Model Routing

> **Scope:** Applies to `/team` only. `delegationRouting` is retired and has no effect on Task calls; the retired-settings notice names it. Codex/Gemini CLI workers: `team.roleRouting`. A route to Claude: `agents.<name>.model` (not in standalone installs; forceInherit: see GETTING-STARTED.md, Model routing configuration).

Declare which provider (`claude`, `codex`, `gemini`, `antigravity`, `grok`, `cursor`) and which model tier should back each canonical role. Routing is resolved **once** at team creation and persisted in `TeamConfig.resolved_routing` — spawn and restart read from the snapshot, so a role's worker CLI and model are stable for the lifetime of the team.

### Example — user target mapping

```jsonc
// .claude/omc.jsonc
{
  "team": {
    "roleRouting": {
      "orchestrator": { "model": "inherit" },
      "planner": { "provider": "claude", "model": "HIGH" },
      "analyst": { "provider": "claude", "model": "HIGH" },
      "executor": { "provider": "claude", "model": "MEDIUM" },
      "debugger": { "provider": "cursor" },
      "critic": { "provider": "codex" },
      "code-reviewer": { "provider": "gemini" },
      "test-engineer": { "provider": "gemini", "model": "MEDIUM" },
    },
  },
}
```

| Role            | Provider        | Model                     |
| --------------- | --------------- | ------------------------- |
| `orchestrator`  | claude (pinned) | inherits invoking session |
| `planner`       | claude          | `HIGH` (opus)             |
| `analyst`       | claude          | `HIGH` (opus)             |
| `executor`      | claude          | `MEDIUM` (sonnet)         |
| `debugger`      | cursor          | cursor-agent default      |
| `critic`        | codex           | codex default             |
| `code-reviewer` | gemini          | gemini default            |
| `test-engineer` | antigravity     | antigravity default       |

### Canonical roles

`orchestrator`, `planner`, `analyst`, `architect`, `executor`, `debugger`, `critic`, `code-reviewer`, `security-reviewer`, `test-engineer`, `designer`, `writer`, `code-simplifier`, `explore`, `document-specialist`.

User-friendly aliases normalize via `normalizeDelegationRole()` — e.g. `reviewer` → `code-reviewer`, `quality-reviewer` → `code-reviewer`, `harsh-critic` → `critic`, `build-fixer` → `debugger`. Accepted alias keys are honored during resolved snapshot creation and later stage routing, not just validation. Unknown roles fail validation at parse time.

### Spec fields (`TeamRoleAssignmentSpec`)

- **provider** — `"claude" | "codex" | "gemini" | "antigravity" | "grok" | "cursor"`. Omitted → defaults to `claude`.
- **model** — tier name (`"HIGH" | "MEDIUM" | "LOW"`) or an explicit model ID. Tiers resolve through `routing.tierModels`.
- **agent** — optional Claude agent name (e.g. `"critic"`, `"executor"`). Only honored when the resolved provider is `claude`.
- **account** — id of a `team.accounts` entry. Only `codex` roles accept it. The worker of that role gets `CODEX_HOME` set to the account's `key.dir`; other roles never get it. An unknown id or a provider without a CLI home variable fails validation and names the `account` field.

### CLI accounts (`team.accounts`)

```jsonc
{
  "team": {
    "accounts": [{ "id": "codex-2", "type": "cli", "key": { "dir": "/home/me/.codex-2" } }],
    "roleRouting": { "critic": { "provider": "codex", "account": "codex-2" } },
  },
}
```

Each entry takes exactly `id`, `type` (`"cli"`), and `key.dir`. `dir` must be an absolute path; `~` is not expanded. Ids are unique and use letters, digits, `_` or `-`. Only the user config (`~/.config/claude-omc/config.jsonc`) may define `team.accounts`; a `team.accounts` key in the project file `.claude/omc.jsonc` fails with an error. A role in either file may name an account defined in the user config.

`orchestrator` is pinned to `claude`; only `model` is user-configurable. Any other key on `orchestrator` is rejected by the validator.

`cursor` launches `cursor-agent` as an interactive worker. Reviewer/verdict roles (`critic`, `code-reviewer`, `security-reviewer`, `test-engineer`) are supported and receive the same structured verdict-output contract as other non-Claude providers. The leader owns the terminal task transition after consuming the verdict; final approval remains a lead-session responsibility.

### Env override

```bash
OMC_TEAM_ROLE_OVERRIDES='{"critic":{"provider":"codex"},"code-reviewer":{"provider":"gemini"}}'
```

Precedence: `OMC_TEAM_ROLE_OVERRIDES` > `.claude/omc.jsonc` (project) > `~/.config/claude-omc/config.jsonc` (user) > built-in defaults. Invalid JSON logs a warning and is ignored — env overrides are best-effort and never abort the run.

### Missing CLI preflight

Team startup strictly preflights only providers that are effective for its initial workers, including idle-worker assignments and explicit role routes. Role routing selects each worker's initial startup provider; later tasks delivered to an existing pane keep that worker's provider and are not re-routed by task role. A missing, relative, or untrusted binary for a selected provider fails before team state or multiplexer side effects are created. Providers that are merely present in the routing snapshot or declared agent list, including providers for roles never selected for a launch, are not probed. Routing is authoritative: the runtime never silently changes a selected role to Claude when its provider is unavailable. During worker recovery, independently preflight the provider before relaunch and fail closed if it is unavailable. Probe provider availability with `omc doctor --team-routing`.

### Stickiness — resolved once, reused everywhere

Resolved routing is immutable per team. It selects each worker's initial startup assignment; later tasks in an existing pane stay on that worker's provider instead of triggering task-role provider re-routing. Editing config mid-team-lifetime does not affect running teams; a new `/team` invocation picks up the new mapping. Spawn and worker-restart use the same snapshot for the workers they launch, including across worktree detaches (the snapshot travels with `TeamConfig`).

### Zero-config behavior

An empty `team.roleRouting` preserves pre-patch behavior: every worker is Claude, model tiers follow `routing.tierModels`, and `/team 3:executor ...` still spawns three Claude Sonnet executors.

## Leader mailbox

The leader reads the reports and questions that workers send it, marks each report it has handled, and answers each open question. Read the mailbox in Phase 7, and whenever `omc team status` reports unread mail:

```bash
omc team api mailbox-list --input '{"team_name":"<team>","worker":"leader-fixed","include_delivered":false}' --json
```

The result lists the unread reports and the open questions. A question that the leader has read is still listed until the leader answers it. `data.next` names the command for each kind that is listed.

Mark a report the leader has handled, by its `message_id`:

```bash
omc team api mailbox-mark-delivered --input '{"team_name":"<team>","worker":"leader-fixed","message_id":"<message_id>"}' --json
```

Answer a question in the text form. Reading or marking a question does not close it; the answer does:

```bash
omc team api send-message --input '{"team_name":"<team>","from_worker":"leader-fixed","to_worker":"<worker>"}' --text-stdin body --json <<'OMC_TEXT'
<answer>
OMC_TEXT
```

If you will not decide, answer that too: tell the worker to go on without it.

## Architecture

```
User: "/team 3:executor fix all TypeScript errors"
              |
              v
      [TEAM ORCHESTRATOR (Lead)]
              |
              +-- Use the session's implicit Claude Code team
              |       -> no TeamCreate call; lead remains current session
              |
              +-- Analyze & decompose task into subtasks
              |       -> explore/architect produces subtask list
              |
              +-- Create task list entries from the implementation plan
              |       -> TODO/task entries #1, #2, #3 with dependencies
              |
              +-- Update task-list entries (pre-assign owners)
              |       -> task #1 owner=worker-1, etc.
              |
              +-- Task(name="worker-1") x 3
              |       -> spawns teammates into the team
              |
              +-- Monitor loop
              |       <- teammate messages (auto-delivered by the active team surface)
              |       -> task-list/TodoWrite review for progress
              |       -> message teammates through the active team surface to unblock/coordinate
              |
              +-- Completion
                      -> request shutdown from each teammate through the active team surface
                      <- shutdown acknowledgement from teammates
                      -> for omc team tmux workers, verify native runtime shutdown
                      -> state_clear(mode="team", session_id="<current_session_id>")
                      -> preserve shared/legacy state for explicit --all cleanup
```

**Native Claude Code team model (2.1.178+):**

```
- No per-team ~/.claude/teams/<name>/ directory is created by this skill.
- No TeamCreate/TeamDelete calls are available.
- `team_name` is accepted by native Claude Code only as ignored legacy metadata; do not rely on it for routing.
- Spawn teammates directly via Agent/Task with `name="worker-N"`.
```

### Stage Handoff Convention

When transitioning between stages, important context — decisions made, alternatives rejected, risks identified — lives only in the lead's conversation history. If the lead's context compacts or agents restart, this knowledge is lost.

**Each completing stage MUST produce a handoff document before transitioning.**

The lead writes handoffs to `.omc/handoffs/<stage-name>.md`.

#### Handoff Format

```markdown
## Handoff: <current-stage> → <next-stage>

- **Decided**: [key decisions made in this stage]
- **Rejected**: [alternatives considered and why they were rejected]
- **Risks**: [identified risks for the next stage]
- **Files**: [key files created or modified]
- **Remaining**: [items left for the next stage to handle]
```

#### Handoff Rules

1. **Lead reads previous handoff BEFORE spawning next stage's agents.** The handoff content is included in the next stage's agent spawn prompts, ensuring agents start with full context.
2. **Handoffs accumulate.** The verify stage can read all prior handoffs (plan → prd → exec) for full decision history.
3. **On team cancellation, handoffs survive** in `.omc/handoffs/` for session resume. They are not deleted by native Claude Code team cleanup; no `TeamDelete` call exists in Claude Code 2.1.178+.
4. **Handoffs are lightweight.** 10-20 lines max. They capture decisions and rationale, not full specifications (those live in deliverable files like DESIGN.md).

#### Example

```markdown
## Handoff: team-plan → team-exec

- **Decided**: Microservice architecture with 3 services (auth, api, worker). PostgreSQL for persistence. JWT for auth tokens.
- **Rejected**: Monolith (scaling concerns), MongoDB (team expertise is SQL), session cookies (API-first design).
- **Risks**: Worker service needs Redis for job queue — not yet provisioned. Auth service has no rate limiting in initial design.
- **Files**: DESIGN.md, TEST_STRATEGY.md
- **Remaining**: Database migration scripts, CI/CD pipeline config, Redis provisioning.
```

## Windows psmux tmux-compatible gate

On native Windows, do **not** tell users that `/team` requires WSL or that tmux is unavailable until the actual tmux-compatible binary has been checked. Native [psmux](https://github.com/psmux/psmux) installs a `tmux`-compatible command (often `tmux` / `tmux.cmd`) and is a supported Team multiplexer.

Before blocking or falling back on Windows:

1. Check `tmux -V` (or the platform equivalent such as `where tmux` followed by `tmux -V`).
2. Treat a successful psmux-backed `tmux -V` as tmux available.
3. If psmux/tmux is available, continue the normal Team flow; do not emit WSL-required guidance.
4. Only when no tmux-compatible binary is available, tell the user to install psmux for native Windows support or use WSL2 as an alternative.

## Run cost limit

Before the first unit of work, ask the user once, in one sentence in their language: "What USD cost limit should this run have? (give an amount, or say none)". Always ask, even when a limit is already set: an earlier run's amount does not carry over. Skip the question only when no user can answer (headless run). If the user gives an amount, run `omc budget usd <amount>` once the run's state file is active (the command needs an active run), and report its one-line result. No amount: change nothing. The limit applies from the next tool call.

## Communication Patterns

### Teammate to Lead (task completion report)

```json
{
  "type": "message",
  "recipient": "team-lead",
  "content": "Completed task #1: Fixed 3 type errors in src/auth/login.ts and 2 in src/auth/session.ts. All files pass tsc --noEmit.",
  "summary": "Task #1 complete"
}
```

### Lead to Teammate (reassignment or guidance)

```json
{
  "type": "message",
  "recipient": "worker-2",
  "content": "Task #3 is now unblocked. Also pick up task #5 which was originally assigned to worker-1.",
  "summary": "New task assignment"
}
```

### Broadcast (use sparingly -- sends N separate messages)

```json
{
  "type": "broadcast",
  "content": "STOP: shared types in src/types/index.ts have changed. Pull latest before continuing.",
  "summary": "Shared types changed"
}
```

## CLI Workers (Codex and Gemini)

The team skill supports **hybrid execution** combining Claude agent teammates with external CLI workers (Codex CLI and Gemini CLI). Both types can make code changes -- they differ in capabilities and cost. These are standalone CLI tools, not MCP servers.

### Execution Modes

Tasks are tagged with an execution mode during decomposition:

| Execution Mode  | Provider               | Capabilities                                                                                                                                                                               |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claude_worker` | Claude agent           | Full Claude Code tool access (Read/Write/Edit/Bash/Task). Best for tasks needing Claude's reasoning + iterative tool use.                                                                  |
| `codex_worker`  | Codex CLI (tmux pane)  | Full filesystem access in working_directory. Runs autonomously via tmux pane. Best for code review, security analysis, refactoring, architecture. Requires `npm install -g @openai/codex`. |
| `gemini_worker`      | Gemini CLI (tmux pane)      | Full filesystem access in working_directory. Runs autonomously via tmux pane. Best for UI/design work, documentation, large-context tasks. Requires `npm install -g @google/gemini-cli` (enterprise/API-key tier). |
| `antigravity_worker` | Antigravity CLI (tmux pane) | Full filesystem access in working_directory. Runs autonomously via tmux pane. Same strengths as gemini_worker; Google's successor to the Gemini CLI. Install per the [official instructions](https://antigravity.google) (`agy` binary). |

### Explicit CLI worker syntax

- `/team N:codex "<task>"`, `N:gemini`, and `N:antigravity` start the CLI workers with `omc team N:<agent> "<task>"`, for example `omc team 2:codex "review architecture"`.
- `@host` after an agent (`2:codex@build`, or `2:codex@build:/srv/app` for the repo path) runs those workers over SSH on a host from the user ssh registry; `omc team` reads it. Setup and limits: `docs/TOOLS.md`, section `Remote team workers`.
- How CLI workers run in tmux panes and their startup evidence timeouts are in [reference.md](reference.md).
- After the start command, wait with `omc team wait <team-name>` in the background and end your turn; see [CLI workers](SKILL.md#cli-workers-omc-team).

### When to Route Where

| Task Type                        | Best Route                     | Why                                                 |
| -------------------------------- | ------------------------------ | --------------------------------------------------- |
| Iterative multi-step work        | Claude teammate                | Needs tool-mediated iteration + team communication  |
| Code review / security audit     | CLI worker or specialist agent | Autonomous execution, good at structured analysis   |
| Architecture analysis / planning | architect Claude agent         | Strong analytical reasoning with codebase access    |
| Refactoring (well-scoped)        | CLI worker or executor agent   | Autonomous execution, good at structured transforms |
| UI/frontend implementation       | designer Claude agent          | Design expertise, framework idioms                  |
| Large-scale documentation        | writer Claude agent            | Writing expertise + large context for consistency   |
| Build/test iteration loops       | Claude teammate                | Needs Bash tool + iterative fix cycles              |
| Tasks needing team coordination  | Claude teammate                | Needs team/conversation status updates              |

### Example: Hybrid Team with CLI Workers

```
/team 3:executor "refactor auth module with security review"

Task decomposition:
#1 [codex_worker] Security review of current auth code -> output to .omc/research/auth-security.md
#2 [codex_worker] Refactor auth/login.ts and auth/session.ts (uses #1 findings)
#3 [claude_worker:designer] Redesign auth UI components (login form, session indicator)
#4 [claude_worker] Update auth tests + fix integration issues
#5 [gemini_worker] Final code review of all changes
```

The lead runs #1 (Codex security analysis), then #2 and #3 in parallel (Codex refactors backend, designer agent redesigns frontend), then #4 (Claude teammate handles test iteration), then #5 (Gemini final review).

### Pre-flight Analysis (Optional)

For large ambiguous tasks, run analysis before team creation:

1. Spawn `Task(subagent_type="oh-my-claudecode:planner", ...)` with task description + codebase context
2. Use the analysis to produce better task decomposition
3. Create team and tasks with enriched context

This is especially useful when the task scope is unclear and benefits from external reasoning before committing to a specific decomposition.

## Error Handling

### Teammate Fails a Task

1. Teammate reports the failure to the lead through the active team/conversation surface
2. Lead decides: retry (reassign same task to same or different worker) or skip
3. To reassign: update the active task-list entry with the new owner, then message the new owner through the active team surface

In `omc team`, retry with `omc team retry <team-name> <task-id>` under the same task number, adding `--worker`, `--model`, `--effort` or `--override "<reason>"` when needed. Do not create a replacement task: it loses the failure count and does not unblock the tasks waiting on the original.

When a worker reports that its claim expired, check its work first. To put the task back in the queue, stop that worker's CLI and run `omc team api recover-worker`; this needs a checkpoint from the worker. Without one, finish the task yourself and close the team with `omc team shutdown <team-name> --force`.

### Teammate Gets Stuck (No Messages)

1. Lead detects via TodoWrite or the active task-list surface -- task stuck in `in_progress` for too long
2. Lead messages the teammate asking for status through the active team surface
3. If no response, consider the teammate dead
4. Reassign the task to another worker through the active task-list surface

### Dependency Blocked

1. If a blocking task fails, the lead must decide whether to:
   - Retry the blocker
   - Remove the dependency by updating the active task-list entry's `blockedBy` metadata
   - Skip the blocked task entirely
2. Communicate decisions to affected teammates through the active team surface

### Teammate Crashes

1. Internal tracking for that teammate will show unexpected status
2. Lead reassigns orphaned tasks to remaining workers
3. If needed, spawn a replacement teammate with `Task(name="worker-N", subagent_type="...")`

## Team + Ralph Composition

When the user invokes `/team ralph`, team mode wraps itself in Ralph's persistence loop. This provides:

- **Team orchestration** -- multi-agent staged pipeline with specialized agents per stage
- **Ralph persistence** -- retry on failure, architect verification before completion, iteration tracking

### Activation

`/team ralph "task"` or `/oh-my-claudecode:team ralph "task"` itself turns on the composition. A `MAGIC KEYWORD: RALPH` hook message is not required: the quoted form produces none, and an unquoted task may produce one. The lead writes both linked states as described under [State Linkage](#state-linkage).

Team itself is explicit-only: the keyword detector never starts it from the word "team" in a prompt.

### State Linkage

Both modes write their own state files with cross-references:

```
// Team state (via state_write)
state_write(mode="team", session_id="<current_session_id>", active=true, current_phase="team-plan", state={
  "team_name": "build-rest-api",
  "linked_ralph": true,
  "task": "build a complete REST API"
})

// Ralph state (via state_write)
state_write(mode="ralph", session_id="<current_session_id>", active=true, iteration=1, max_iterations=10, current_phase="execution", state={
  "linked_team": true,
  "team_name": "build-rest-api"
})
```

### Execution Flow

1. Ralph outer loop starts (iteration 1)
2. Team pipeline runs: `team-plan -> team-prd -> team-exec -> team-verify`
3. If `team-verify` passes: Ralph runs architect verification (STANDARD tier minimum)
4. If architect approves: both modes complete, run `/oh-my-claudecode:cancel`
5. If `team-verify` fails OR architect rejects: team enters `team-fix`, then loops back to `team-exec -> team-verify`
6. If fix loop exceeds `max_fix_loops` (enforced only with `OMC_TEAM_PHASE_GUARD=1`): the phase guard sets the team to `failed` with `active: false`. It starts no retry; the lead reports what failed in each loop and waits for the decision of the user or the lead (see Gotchas, item 12)
7. At `max_iterations` the Stop hook adds 10 and Ralph goes on. It does not end the run or set `failed`. The run ends when the lead runs `/oh-my-claudecode:cancel`, or at the hard limit `security.hardMaxIterations` (default 500, 200 with `OMC_SECURITY=strict`). The hard limit ends Ralph only: the Stop hook can still send the lead back to work for the team until `/oh-my-claudecode:cancel`

## Running omc check

`omc check` writes its pass records and logs under the global OMC state root and runs the project's builds and tests, which can write ignored files into the tree it judges. Only a worker that may write files runs it, and only in its own worktree, because it judges the tree it starts in. When `OMC_RALPH_VERIFY_REUSE=1`, the worker prompt adds one line for a reviewer and one for a read-only role:

- Reviewer: "Do not run `omc check`: a reviewer writes no files, and the check runs builds and tests that write files into the tree under review."
- Read-only role: "Do not run `omc check`: a read-only role may not write files, and the check runs builds and tests that write files in the tree."

## Gotchas

1. **Internal/lifecycle task entries may pollute task-list output** -- If Claude Code reports internal lifecycle entries for spawned teammates, filter them when counting real task progress. The subject of an internal task is often the teammate's name.

2. **No atomic claiming** -- Native task-list/TodoWrite state does not provide transactional claiming. Two teammates could race to claim the same task. **Mitigation:** The lead should pre-assign owners before spawning teammates. Teammates should only work on tasks assigned to them.

3. **Task IDs are strings when exposed by task-list tools** -- IDs may be auto-incrementing strings ("1", "2", "3"), not integers. Always pass string values to `taskId` fields when using task-list tools.

4. **No TeamDelete cleanup** -- Claude Code 2.1.178+ removed `TeamDelete`; use shutdown messages plus OMC state cleanup.

5. **Messages are auto-delivered** -- Teammate messages arrive to the lead as new conversation turns. No polling or inbox-checking is needed for inbound messages. However, if the lead is mid-turn (processing), messages queue and deliver when the turn ends.

6. **Do not put secrets in teammate prompts** -- Prompts can be retained in logs, state, or conversation history. Keep credentials and sensitive data out of teammate prompts.

7. **Shutdown acknowledgements are state/reporting events** -- After a teammate approves shutdown and terminates, track that acknowledgement in OMC state/reporting. Do not expect a Claude Code team membership config to update.

8. **shutdown_response needs request_id** -- The teammate must extract the `request_id` from the incoming shutdown request JSON and pass it back. The format is `shutdown-{timestamp}@{worker-name}`. Fabricating this ID will cause the shutdown to fail silently.

9. **Team name must be a valid slug** -- Use lowercase letters, numbers, and hyphens. Derive from the task description (e.g., "fix TypeScript errors" becomes "fix-ts-errors").

10. **Broadcast is expensive** -- Each broadcast sends a separate message to every teammate. Use `message` (DM) by default. Only broadcast for truly team-wide critical alerts.

11. **CLI worker lifetime follows the provider** -- See [reference.md](reference.md) (How CLI Workers Operate). Tmux CLI workers do not use Claude Code's native task-list or team messaging surfaces.

12. **Phase guard for `state_write` (opt-in)** -- With `OMC_TEAM_PHASE_GUARD=1`, a `state_write` of `team` into `team-verify` is refused while a task is `in_progress`, or `pending` with an owner. Tasks are read from `[$CLAUDE_CONFIG_DIR|~/.claude]/tasks/session-<first 8 chars of session_id>/`, then from `[$CLAUDE_CONFIG_DIR|~/.claude]/tasks/<session_id>/`. Internal tasks (`metadata._internal`) are skipped. If no task list is found, pass `tasks_total` and `tasks_completed` in the same write; a write with fewer completed than total is refused, and a write with neither gets a notice that the check did not run. With the variable set, each entry into `team-fix` adds one to `fix_loop_count`; past `max_fix_loops` (default 3, minimum 1) the state becomes `failed` with `active: false`, and the lead reports what failed in each loop and waits for the decision of the user or the lead. The guard does not read `linked_ralph`, so the result is the same with linked Ralph. Within a run `fix_loop_count` never decreases. A write without `fix_loop_override_reason` cannot raise `max_fix_loops` above the current value, and the lower of the current and written values stands. The reason must be a non-empty string recorded from the user's or the lead's decision; with it, the written `max_fix_loops` is used as given. Within a run, that reason is the only way to raise the limit; on a `team-plan` write to an inactive or terminal state, a new run starts from zero and takes its own `max_fix_loops` as written. A `team-plan` write over an active, non-terminal state keeps `fix_loop_count` and the limit, because the guard cannot tell a new run from a resumed one. Without the variable, behaviour is unchanged.
