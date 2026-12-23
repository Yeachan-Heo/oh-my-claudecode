# Session coordinator

The session coordinator is an MCP server that lets an external controller start, follow and answer background Claude Code
sessions. It is a separate stdio server (`omc session-coordinator serve`). It is not in the plugin's `.mcp.json` and not in
the MCP registry, so an ordinary session does not pay for its tools.

## Setup

```
omc session-coordinator setup --client claude            # prints: claude mcp add --scope user omc_coordinator -- <node> <bundle>
omc session-coordinator setup --client codex             # prints the [mcp_servers.omc_coordinator] table
omc session-coordinator setup --client codex --write     # writes the table into config.toml between the coordinator's markers
omc session-coordinator setup --check                   # host version, claude agents --json
omc session-coordinator setup --smoke                   # start a session, wait for one turn, stop it
omc session-coordinator status                           # the registry as JSON
```

`--write` keeps a copy of the old config under the coordinator's `backups` directory and replaces only the block between
`# BEGIN OMC SESSION COORDINATOR` and `# END OMC SESSION COORDINATOR`. The Claude MCP registry (`~/.claude.json`) is not changed by setup. The bundle `bridge/session-coordinator-mcp.cjs` is not committed: in a git checkout run `npm run build` first. Setup exits 1 with `bundle_missing` and names the file until it exists, and it registers nothing.

## Switches and limits

| Setting | Default | Effect |
|---|---|---|
| `OMC_COORDINATOR_MCP_MUTATIONS=1` | off | Change tools run and are listed. Without it only the read tools are listed and a change call returns `mutations_disabled`. |
| `OMC_COORDINATOR_MCP_ROOTS` | empty | Paths separated like `PATH`. A session may start, be registered with `register_session`, or be sent a prompt with `send_prompt` only in a directory under one of them; with none set, all of these are refused (`root_not_allowed`). |
| `OMC_COORDINATOR_MCP_WEBHOOK_URL` | unset | Each new event row is POSTed (3 s limit, no retry), once across all coordinator processes on the state directory. The position per address and session is kept in `webhook-cursors.json` there, so a restart posts the rows written while no server ran. Delivery is at least once: a crash between the post and the position write posts the last row again, so skip a repeat by the `event_id` in the body. Only `https`, or `http` to the loopback address. |
| `coordinator.enabled` in `.omc-config.json` | off | Needed for `register_session`, and for the Stop and session-end hooks to write turns and session events for a registered session. |
| `OMC_JEV_SESSION_STARTER` | `claude` | The claude command the coordinator runs. |
| `OMC_COORDINATOR_GATE_DEADLINE_MS` | 590000 | Script-only (scripts/coordinator-gate.mjs): how long a gate waits for an answer. Tests shorten it. |
| `OMC_COORDINATOR_SESSION_KEY` | set by the coordinator | Script-only: the event-log key of a coordinated session, read by the hook scripts. Not set by hand. |
| `OMC_JEV_POOL=1`, `OMC_JEV_POOL_MAX_SESSIONS` | off | A session ceiling shared with the pool of `jev-session`. A full pool refuses the start with `session_limit`. |

A `permission_mode` given to a start must be one of `default`, `acceptEdits`, `plan`, `auto`, `dontAsk` (otherwise
`permission_mode_not_allowed`). The coordinator never passes `bypassPermissions` or `--dangerously-skip-permissions`.

A prompt, name, model or worktree that starts with `-` is refused (`argument_not_allowed`): the host CLI would read it as an
option. A prompt that starts with `/` or `!` is refused too (`prompt_not_allowed`).

Limits of the server: a start, a resume, a `claude agents --json` read and a `claude logs` read run as blocking child processes.
While one runs (up to 120 s for a start, 10 s for an agents read) the server answers no other request, so its gates, answers and
webhook wait. The registry lock waits up to 10 s for another coordinator process, then answers `registry_busy`. The webhook cursor lock waits up to 5 s: a start that cannot take it stays off (logged), and a poll that cannot take it retries on the next tick.

The gate hooks, the 600 s hook timeout and the shape of `claude agents --json` are not verified on a real host yet: the host
probes below have not been run against it (see Host probes).

## Tools

Read tools (listed always):

| Tool | Purpose |
|---|---|
| `omc_coordinator_list_sessions` | Host sessions, with `registered` |
| `omc_coordinator_read_status` | One session: host row and registration |
| `omc_coordinator_read_events` | Event log after a sequence number (seq is the row number) |
| `omc_coordinator_watch_events` | Wait for the next event, up to `timeout_ms` |
| `omc_coordinator_wait_turn` | Wait for the end of a turn: completed, blocked, or timed out |
| `omc_coordinator_read_turn` | Text of a completed turn, by `turn_id` |
| `omc_coordinator_read_tail` | Last lines of `claude logs`, masked, at most 64 KiB |
| `omc_coordinator_read_artifacts` | List or read files under `artifacts` and `plans` of the session worktree |
| `omc_coordinator_list_questions` | Open questions (AskUserQuestion) |
| `omc_coordinator_list_permission_requests` | Open permission requests, tool input masked |

Change tools (listed and run only with `OMC_COORDINATOR_MCP_MUTATIONS=1`):

| Tool | Purpose |
|---|---|
| `omc_coordinator_start_session` | Start a session: `cwd`, `prompt` (required), `name`, `model`, `profile`, `worktree`, `permission_mode`, `deny_instead_of_prompting`, `idempotency_key` |
| `omc_coordinator_stop_session` | `claude stop` on the short id |
| `omc_coordinator_send_prompt` | Send a message to an idle session; `on_fork` is `adopt` (default) or `stop`; returns `after_seq`, which `wait_turn` takes as its `after_seq` |
| `omc_coordinator_submit_answer` | Answer an open question by option label |
| `omc_coordinator_decide_permission` | Allow or deny an open permission request |
| `omc_coordinator_report_status` | Write a note into the event log |
| `omc_coordinator_register_session` | Add a host session by its session id (needs `coordinator.enabled`) |
| `omc_coordinator_delegate_plan` | Start a session running `/oh-my-claudecode:ralplan <task>` |
| `omc_coordinator_delegate_execute` | Start a session that carries out a plan file |

Every result is `{ "ok": true, "operation", "data" }` or `{ "ok": false, "operation", "error": { "code", "message" } }`.

## Error codes

Every refusal has one of these codes in `error.code`. Each tool may return only some of them.

`mutations_disabled`, `unknown_tool`, `session_not_found`, `session_required`, `prompt_required`, `prompt_not_allowed`, `on_fork_invalid`, `session_busy`, `waiting_for_input`, `session_not_running`, `session_id_pending`, `session_id_invalid`, `session_forked`, `send_failed`, `turn_failed`, `turn_ended_without_event`, `turn_id_invalid`, `turn_not_found`, `logs_failed`, `hooks_not_enabled`, `host_missing`, `host_too_old`, `host_read_failed`, `root_not_allowed`, `cwd_not_found`, `workspace_not_trusted`, `profile_not_found`, `permission_mode_not_allowed`, `session_limit`, `start_pending`, `start_failed`, `stop_failed`, `question_not_found`, `question_expired`, `invalid_option`, `invalid_answer`, `answers_required`, `already_resolved`, `request_not_found`, `permission_expired`, `decision_invalid`, `file_not_found`, `file_too_large`, `path_not_allowed`, `note_required`, `task_required`, `plan_path_required`, `webhook_url_refused`, `registry_unreadable`, `invalid_key`, `session_id_required`, `question_id_required`, `request_id_required`.

## How a turn is decided

A turn ends when the event log holds `turn_completed` (written by the plugin's Stop hook when nothing blocked the stop) and
the host reports the session `done`. Either alone does not end it: a Stop hook may block, and a `done` host with no event
means the hook did not run. Three reads of `done` without an event give `turn_ended_without_event`.

A turn can hold more than one `turn_completed` row: when a later Stop of the same turn is released again, it writes another.
The last row of the turn is the one that counts; readers take it and do not expect a single row.

## Approval gates

A session started by the coordinator gets hooks in its `--settings` file, written as `node scripts/coordinator-gate.mjs
<mode>` with no `run.cjs` in between:

- `register` (SessionStart) records `session_registered`.
- `stop-failure` (StopFailure) records `turn_failed`.
- `question` (PreToolUse, matcher `AskUserQuestion`) records `question`, then waits for `submit_answer`. The answer goes
  back as `updatedInput.answers`.
- `permission` (PermissionRequest, matcher `*`) records `permission_request` and `action_needed`, then waits for
  `decide_permission`.

A gate waits 590 s by default (`OMC_COORDINATOR_GATE_DEADLINE_MS` overrides it). Without an answer it records
`question_expired` or `permission_expired`, gives no decision, and the host shows the prompt to the user as usual. Late
answers are refused. A session added with `register_session` has no gates, because a gate would hold a window the user is
sitting at.

The plugin's own `PermissionRequest` hooks in `hooks/hooks.json` run in the same session as the coordinator's gate; the
coordinator's gate is one more hook for the request.

## Host facts the design depends on

- `claude --bg --resume <full id>` continues the session or starts a copy and prints a `note:` line. A copy under a new id is
  adopted (default) or stopped (`on_fork: "stop"`).
- `claude agents --json` lists `id`, `sessionId` (when set), `state`, `status` and `waitingFor`. These shapes are taken from
  the host documentation and the fake host of the tests; `scripts/coordinator-probe.mjs shapes` checks them on a real host.
- Stop hooks may block a stop (ralph does), so a Stop without `turn_completed` is not a finished turn.

## Host probes (owner)

`scripts/coordinator-probe.mjs` runs the three host probes on a machine with a logged-in Claude Code account:

- `hooks`: are hooks in a `--settings` file run in a `--bg` session. Outcome decides whether the gates stay in the settings
  file (the default in this build) or move to `hooks/hooks.json`.
- `timeout`: does the host honour a hook `timeout` above 600 s. Outcome decides the gate hook timeout (600 s here, with a
  590 s own deadline; 3600 s and 3590 s if the probe is open).
- `shapes`: the output shapes of `claude agents --json`, `--bg`, `--resume`, `stop` and `logs`.

Results are not recorded yet: the probes were not run in this build. Until they are, the gate timeout is 600 s and the
gates use the settings file.

## Data and privacy

Event rows, the registry and the pending gate files are under the global OMC state root (`coordinator/`). Text stored in
an event row goes through the secret mask. Tool input of a permission request is masked. Log tails are masked. The
registry holds the session settings path and the working directory.
