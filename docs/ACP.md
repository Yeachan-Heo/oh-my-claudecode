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

- `initialize` returns `protocolVersion: 1` and declares `loadSession`.
- `session/new` takes an absolute `cwd` and the client's `mcpServers` (stdio, http or sse).
- `session/prompt` streams `agent_message_chunk`, `tool_call` and `tool_call_update` through
  `session/update`, and ends with a `stopReason` (`end_turn`, `cancelled` or `max_turn_requests`).
- `session/cancel` interrupts the running turn, which then ends as `cancelled`.
- A tool that needs a decision sends `session/request_permission` with `allow_once` and `reject_once`.
- `session/set_mode` takes `default`, `acceptEdits` or `plan`.
- `session/load` resumes a saved session. The saved transcript is replayed as `session/update`, and the
  turns are not run again. The working directory must be the one the session was saved in.

Incoming lines larger than `OMC_ACP_MAX_MESSAGE_BYTES` (default 64 MiB) end the agent with
`ACP_MESSAGE_TOO_LARGE`.

## omc serve

`omc serve` runs the same engine behind a local HTTP API. It listens on `127.0.0.1` only. Every request except
`GET /health` needs `OMC_SERVE_TOKEN` as a bearer token, and the server refuses to start without one.

```bash
OMC_ACP_AGENT=1 OMC_SERVE_TOKEN=... omc serve --port 8765
```

| Method | Path | Result |
| --- | --- | --- |
| GET | `/health` | `{status: "ok"}`, no token needed |
| GET | `/v1/models` | One model, `omc` |
| GET | `/v1/capabilities` | What this server supports, including the settings below |
| POST | `/v1/runs` | `{prompt, session?}` returns 202 and `run_id` |
| GET | `/v1/runs/:id/events` | SSE: `message.delta`, `tool.start`, `tool.end`, `approval.requested`, `run.completed`, `run.failed`, `run.cancelled` |
| POST | `/v1/runs/:id/approval` | `{approval_id, decision}` with `allow` or `deny`; 409 `approval_not_pending` once decided or timed out |
| POST | `/v1/runs/:id/steer` | `{text}`; 409 `run_not_accepting_steer` unless the run is running |
| POST | `/v1/runs/:id/stop` | Cancels the run |
| POST | `/v1/chat/completions` | OpenAI-style reply, optionally streamed and ending with `[DONE]` |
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
