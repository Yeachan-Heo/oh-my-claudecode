# OMC as an ACP agent

OMC can run as an [Agent Client Protocol](https://agentclientprotocol.com) agent. An editor starts it
as a subprocess and talks to it over stdin and stdout, one JSON-RPC message per line. The agent runs
on the Claude Agent SDK, so the machine needs a logged-in `claude`.

This is the reverse of `omc acp` (the client that drives external agents). Editors use `omc-acp`;
`omc acp agent` is the same command.

The feature is off unless `OMC_ACP_AGENT=1` is set. Without it, `omc acp agent` and `omc serve` exit
with code 1.

## Check the setup

```bash
OMC_ACP_AGENT=1 omc-acp --status --json
OMC_ACP_AGENT=1 omc acp agent --check
```

`--status --json` prints the protocol envelope. `--check` reports whether the SDK loads, whether
`claude` is on the PATH, and whether an API key, a Claude Code credentials file or a macOS Keychain login exists.

## Editor setup

Every editor runs the same command. Set `OMC_ACP_AGENT=1` in the environment of that command.
Permission prompts go to the editor, so the editor decides what runs. OMC is not a sandbox.

Zed (`settings.json`):

```json
{
  "agent_servers": {
    "OMC": {
      "command": "omc-acp",
      "args": [],
      "env": { "OMC_ACP_AGENT": "1" }
    }
  }
}
```

JetBrains IDEs (`acp.json`), with the same command and environment:

```json
{
  "agent_servers": {
    "OMC": {
      "command": "omc-acp",
      "args": [],
      "env": { "OMC_ACP_AGENT": "1" }
    }
  }
}
```

Neovim (CodeCompanion), Emacs (agent-shell) and VS Code: register an ACP agent whose command is
`omc-acp` and whose environment includes `OMC_ACP_AGENT=1`. The key names differ per client, so use
the client's own ACP documentation for the file and the keys.

## Protocol

- `initialize` returns `protocolVersion: 1`, declares `loadSession` and `sessionCapabilities` (`list`, `fork`,
  `resume`, `close`). A client that reports `clientCapabilities.fs.readTextFile` gets the `editor_read` tool:
  the session reads files through `fs/read_text_file`, so it sees unsaved changes. `editor_read` takes an
  absolute path; a relative one is refused with an error result.
- `session/new` takes an absolute `cwd` and the client's `mcpServers` (stdio, http or sse).
- `session/prompt` streams `agent_message_chunk`, `tool_call` and `tool_call_update` through
  `session/update`, and ends with a `stopReason` (`end_turn`, `cancelled` or `max_turn_requests`).
- `session/cancel` interrupts the running turn, which then ends as `cancelled`.
- A tool that needs a decision sends `session/request_permission` with `allow_once`, `reject_once`,
  `allow_always` and `reject_always`. An `always` answer applies to that tool, whatever its input, for the rest of
  the thread; the options are named accordingly (`Always allow Bash in this thread`). A cancelled request, no answer
  or a closed connection denies the tool.
- `session/new`, `session/load`, `session/resume` and `session/fork` return `modes`. `modes.currentModeId` is the
  permission mode of the session's profile (`default` without one). `availableModes` lists `default`, `acceptEdits` and
  `plan`, and `dontAsk` too when it is the current mode.
- `session/set_mode` takes `default`, `acceptEdits` or `plan`.
- `session/set_model` takes `modelId`. `session/set_config_option` takes `configId` `model` (a model id) or
  `thinking` (`default`, or a positive thinking budget in tokens).
- `session/list` takes an absolute `cwd` and returns the sessions saved for it, most recent first. A session
  that never ran has no Claude session to continue, so it is not listed.
- `session/resume` continues a saved session without replaying it. If that session is live, its running turn is
  cancelled first. `session/fork` starts a new session from a saved one and leaves the original as it is.
  `session/close` cancels a running turn and ends the live session; its saved record can still be loaded or resumed.
- The OMC plugin is loaded into each session, and the slash commands the SDK reports are sent as
  `available_commands_update`, without the commands that open a terminal screen.
- `session/load` resumes a saved session. The saved transcript is replayed as `session/update`, and the
  turns are not run again. The working directory must be the one the session was saved in.

Incoming lines larger than `OMC_ACP_MAX_MESSAGE_BYTES` (default 64 MiB) end the agent with
`ACP_MESSAGE_TOO_LARGE`.

## Profiles and graph mode

`omc acp agent --profile <name>` applies a model profile from `modelProfiles` to every session. Its `main`
model is the session model. Its `permissionMode` (`default`, `acceptEdits`, `plan` or `dontAsk`) replaces the
mode `default` that a session otherwise starts in, and it is the `currentModeId` the session reports. Its `role` names an OMC agent, for example `executor`, whose prompt is added to the
system prompt. An unknown profile or role, and a malformed profile, stops the agent before it serves the editor.
Other profiles in the config are not checked until a session selects them. The profile is read from the directory
the process starts in (the editor's workspace, for most editors), not from each session's `cwd`.

`omc acp agent --graph <file>` runs the graph descriptor in `<file>` once per prompt. The prompt is the goal
of the run, and the response is the output the run recorded for its terminal verification node
(`terminal_verification_node_id`). The output is read from the run journal under `.omc/graph-runs` of the session
directory. An agent node's recorded output is cut to 2000 characters, and its agent and command nodes run in the working
directory of the session. A failed run is an error of the prompt. `session/cancel` and `session/close` stop a running graph
prompt before its next node starts: a node already running finishes, and the prompt ends as `cancelled`.
A graph session has no Claude conversation: `session/set_model`, `session/set_mode`,
`session/set_config_option`, `session/load`, `session/list`, `session/resume` and `session/fork` do not apply to it
and are not advertised, and an approval gate is denied. Graph mode also advertises no `mcpCapabilities` (its
`mcpServers` are not used), and no session reports `modes`. The descriptor path is resolved against the process
directory, like the profile.

Both flags need `OMC_ACP_AGENT=1`.

## omc serve

`omc serve` runs the same engine behind a local HTTP API. It listens on `127.0.0.1` only. Every request except
`GET /health` needs `OMC_SERVE_TOKEN` as a bearer token, and the server refuses to start without one.

```bash
OMC_ACP_AGENT=1 OMC_SERVE_TOKEN=... omc serve --port 8765
```

A finished run stays readable for 10 minutes, and a named session closes after 10 minutes without a run. After that the run answers 404 and the next run with the same `session` starts a new conversation.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/health` | `{status: "ok"}`, no token needed |
| GET | `/v1/models` | One model, `omc` |
| GET | `/v1/capabilities` | What this server supports, including the settings below |
| POST | `/v1/runs` | `{prompt, session?}` returns 202 and `run_id` |
| GET | `/v1/runs/:id/events` | SSE: `message.delta`, `tool.start`, `tool.end`, `approval.requested`, `steer.dropped`, `run.completed`, `run.failed`, `run.cancelled` |
| POST | `/v1/runs/:id/approval` | `{approval_id, decision}` with `allow` or `deny`; 409 `approval_not_pending` once decided or timed out |
| POST | `/v1/runs/:id/steer` | `{text}`; 409 `run_not_accepting_steer` unless the run is running. The text is sent to the model only after the answer in progress ends, so the tools of that answer run on the original request first. If the turn ends by cancel, an error or the turn limit, the text is not sent to the model: the run then emits one `steer.dropped` event with `{text}` for each such text, before its final event (`run.completed`, `run.cancelled` or `run.failed`) |
| POST | `/v1/runs/:id/stop` | Cancels the run |
| POST | `/v1/chat/completions` | OpenAI-style reply, optionally streamed and ending with `[DONE]`; tools that need approval are denied. The conversation goes to the model as one prompt: `system` and `developer` text first, then the earlier `user` and `assistant` turns, then the last `user` message. Any other role gets 400 `unsupported_role`. Content is a string or text parts; any other part gets 400 `unsupported_content` |
| POST | `/v1/responses` | OpenAI-style response; `previous_response_id` continues its session, `conversation` names one; no streaming |
| POST | `/api/jobs` | `{prompt, interval_seconds}` runs the prompt every interval; lives only as long as the server |
| GET | `/api/jobs` | Jobs with `last_error` when a tick could not start |

Requests without the bearer token get 401.

Chat and responses requests:

- A request without `X-OMC-Session-Id` gets a fresh session and folds all its messages into one prompt. The
  last message must come from the user.
- `X-OMC-Session-Id` continues the named session and sends only the last user message.
- `Idempotency-Key` on a request that is not streamed returns the stored answer of the first request with that
  key, and starts no new run.
- `Read`, `Grep` and `Glob` run without asking; every other tool is denied. In a stream each tool use is sent as
  `omc.tool.progress` with its name, unless `tool_progress_events` is `false`. A keep-alive comment goes out every
  10 seconds.

Approval requests wait 300 seconds for a decision and are denied after that. The `approval.requested` event
carries a 500-character preview of the input with tokens redacted.
