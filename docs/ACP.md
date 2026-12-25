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

A finished run stays readable for 10 minutes, and a named session closes after 10 minutes without a run. After that the run answers 404 and the next run with the same `session` starts a new conversation. A `/v1/responses` conversation resumes its Claude session instead.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/health` | `{status: "ok"}`, no token needed |
| GET | `/v1/models` | One model, `omc` |
| GET | `/v1/capabilities` | What this server supports, including the settings below |
| POST | `/v1/runs` | `{prompt, session?}` returns 202 and `run_id` |
| GET | `/v1/runs/:id/events` | SSE: `message.delta`, `tool.start`, `tool.end`, `steer.dropped`, `run.completed`, `run.failed`, `run.cancelled` |
| POST | `/v1/runs/:id/steer` | `{text}`. The text waits until the turn in progress has its result, then runs as the next prompt of the run; the run ends at the result of the last one. 200 means it is queued. A text already accepted is dropped, not sent, when the run is stopped, its job is deleted, or its turn fails: the run then emits one `steer.dropped` event with `{text}` for each such text, before its final event. 409 `run_not_accepting_steer` unless the run is running and not being stopped |
| POST | `/v1/runs/:id/stop` | Cancels the run |
| POST | `/v1/chat/completions` | OpenAI-style reply, optionally streamed and ending with `[DONE]`; tools that need approval are denied. The conversation goes to the model as one prompt: `system` and `developer` text first, then the earlier `user` and `assistant` turns, then the last `user` message. Any other role gets 400 `unsupported_role`. Content is a string or text parts; any other part gets 400 `unsupported_content` |
| POST | `/v1/responses` | OpenAI-style response; `previous_response_id` continues the conversation that answered it, `conversation` names a session as `X-OMC-Session-Id` does; no streaming |
| POST | `/api/jobs` | `{prompt, interval_seconds}` runs the prompt every interval, at most 2147483 seconds; lives only as long as the server |
| GET | `/api/jobs` | Jobs with `run_id` (the newest run), `run_ids` (the last 10 runs) and `last_error` when a tick was skipped or could not start |
| DELETE | `/api/jobs/:id` | Stops the job and its running run, and drops its runs |

Requests without the bearer token get 401.

Chat and responses requests:

- A request without `X-OMC-Session-Id` gets a fresh session and folds all its messages into one prompt. The
  last message must come from the user.
- `X-OMC-Session-Id` names a session on `/v1/chat/completions` (responses uses `conversation`). A live session takes only the last user message; a new one gets the folded prompt, system message included.
- `/v1/responses` keeps an unnamed session only for its turn, and resumes the Claude session of the response that `previous_response_id` names. Only the latest response of a conversation can be continued; an older one answers 409, and so does a second response on a chain that is still running. A turn the client cut short ends with status `cancelled` and does not move the chain: its response id is never registered, so the last answer the client holds still continues.
- `Idempotency-Key` on a request that is not streamed returns the stored answer of the first request with that
  key, and starts no new run. The same key on a request with another body or session answers 422. Up to 1000 keys are kept.
- Without the key, a client that disconnects stops its turn. With the key, the turn runs on, so a retry reads its answer.
- Every HTTP session offers only `Read`, `Grep` and `Glob`, no OMC plugin and no MCP server (strict MCP config, so no server from the user's settings either). A PreToolUse hook refuses any other tool, and any path that leaves the session directory: an absolute path, one with `..` or `~`, or a symlink that points out. A glob with an absolute path, `~` or `..` is refused too. Paths and globs are trimmed before the check. Attachments are off for the whole session, including CLAUDE.md from subdirectories, not only `@path`. Client text gets a space after each `@`, so an `@path` in a prompt is not read, and a text that starts with `/` gets a `[client] ` marker in front, so it cannot run a CLI command. A refused use is final, and the client is never asked.
- `Read`, `Grep` and `Glob` run without asking; every other tool is denied without asking the client. In a stream each tool use is sent as
  `omc.tool.progress` with its name, unless `tool_progress_events` is `false`. A keep-alive comment goes out every
  10 seconds.

`tool.start` carries the tool input with its tokens redacted.
