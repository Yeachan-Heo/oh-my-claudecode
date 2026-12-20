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
`claude` is on the PATH, and whether an API key or Claude Code credentials file exists.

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
  the session reads files through `fs/read_text_file`, so it sees unsaved changes.
- `session/new` takes an absolute `cwd` and the client's `mcpServers` (stdio, http or sse).
- `session/prompt` streams `agent_message_chunk`, `tool_call` and `tool_call_update` through
  `session/update`, and ends with a `stopReason` (`end_turn`, `cancelled` or `max_turn_requests`).
- `session/cancel` interrupts the running turn, which then ends as `cancelled`.
- A tool that needs a decision sends `session/request_permission` with `allow_once`, `reject_once`,
  `allow_always` and `reject_always`. An `always` answer applies to that tool for the rest of the thread.
  A cancelled request, no answer or a closed connection denies the tool.
- `session/set_mode` takes `default`, `acceptEdits` or `plan`.
- `session/set_model` takes `modelId`. `session/set_config_option` takes `configId` `model` (a model id) or
  `thinking` (`default`, or a positive thinking budget in tokens).
- `session/list` takes an absolute `cwd` and returns the sessions saved for it, most recent first.
- `session/resume` continues a saved session without replaying it. `session/fork` starts a new session from
  a saved one and leaves the original as it is. `session/close` cancels a running turn and ends the live
  session; its saved record can still be loaded or resumed.
- The OMC plugin is loaded into each session, and the slash commands the SDK reports are sent as
  `available_commands_update`, without the commands that open a terminal screen.
- `session/load` resumes a saved session. The saved transcript is replayed as `session/update`, and the
  turns are not run again. The working directory must be the one the session was saved in.

Incoming lines larger than `OMC_ACP_MAX_MESSAGE_BYTES` (default 64 MiB) end the agent with
`ACP_MESSAGE_TOO_LARGE`.

## Profiles and graph mode

`omc acp agent --profile <name>` applies a model profile from `modelProfiles` to every session. Its `main`
model is the session model. Its `permissionMode` (`default`, `acceptEdits`, `plan` or `dontAsk`) replaces the
default `acceptEdits`. Its `role` names an OMC agent, for example `executor`, whose prompt is added to the
system prompt. An unknown profile or role stops the agent before it serves the editor.

`omc acp agent --graph <file>` runs the graph descriptor in `<file>` once per prompt. The prompt is the goal
of the run, and the response is the output the run recorded for its last node. The output is read from the run
journal under `.omc/graph-runs` of the session directory. An agent node's recorded output is cut to 2000
characters, and its agent nodes run in the directory of the process. A failed run is an error of the prompt.
A graph session has no Claude conversation: `session/set_model`, `session/set_mode`,
`session/set_config_option`, `session/load` and `session/resume` do not apply to it, `session/cancel` does not
stop a running graph prompt, and an approval gate is denied.

Both flags need `OMC_ACP_AGENT=1`.

## omc serve

`omc serve` runs the same engine behind a local HTTP API. It listens on `127.0.0.1` only. Every `/v1`
request needs `OMC_SERVE_TOKEN` as a bearer token, and the server refuses to start without one.

```bash
OMC_ACP_AGENT=1 OMC_SERVE_TOKEN=... omc serve --port 8765
```

| Method | Path | Result |
| --- | --- | --- |
| GET | `/v1/capabilities` | What this server supports |
| POST | `/v1/runs` | `{prompt, session?}` returns 202 and `run_id` |
| GET | `/v1/runs/:id/events` | SSE: `message.delta`, `tool.start`, `tool.end`, `approval.requested`, `run.completed`, `run.failed`, `run.cancelled` |
| POST | `/v1/runs/:id/approval` | `{approval_id, decision}` with `allow` or `deny` |
| POST | `/v1/runs/:id/steer` | `{text}`; 409 `run_not_accepting_steer` unless the run is running |
| POST | `/v1/runs/:id/stop` | Cancels the run |
| POST | `/v1/chat/completions` | OpenAI-style reply, optionally streamed and ending with `[DONE]`; tools that need approval are denied |

Requests without the bearer token get 401.
