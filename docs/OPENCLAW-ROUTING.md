# OpenClaw / Clawhip Routing Contract

This document defines the normalized event contract OMC emits through the OpenClaw bridge for native Clawhip-style consumers.

## Goals

- Keep the raw hook event (`event`) for backward compatibility.
- Add a normalized `signal` object for routing and dedupe-friendly filtering.
- Make command/native gateways receive the same logical payload shape as HTTP gateways.

## Payload shape

HTTP gateways receive JSON with this structure:

```json
{
  "event": "post-tool-use",
  "instruction": "...",
  "timestamp": "2026-03-09T00:00:00.000Z",
  "sessionId": "...",
  "projectPath": "...",
  "projectName": "...",
  "tmuxSession": "...",
  "tmuxTail": "...",
  "signal": {
    "kind": "test",
    "name": "test-run",
    "phase": "failed",
    "routeKey": "test.failed",
    "priority": "high",
    "toolName": "Bash",
    "command": "pnpm test",
    "testRunner": "package-test",
    "summary": "FAIL src/example.test.ts | ..."
  },
  "context": {
    "sessionId": "...",
    "projectPath": "...",
    "toolName": "Bash"
  }
}
```

## `signal` contract

| Field      | Meaning                                                                           |
| ---------- | --------------------------------------------------------------------------------- |
| `kind`     | Routing family: `session`, `tool`, `test`, `pull-request`, `question`, `keyword`  |
| `name`     | Stable logical signal name                                                        |
| `phase`    | Lifecycle phase: `started`, `finished`, `failed`, `idle`, `detected`, `requested` |
| `routeKey` | Canonical routing key for downstream consumers                                    |
| `priority` | `high` for operational signals, `low` for generic tool noise                      |

Additional fields may appear when applicable:

- `toolName`
- `command`
- `testRunner`
- `prUrl`
- `summary`

## Native command gateway contract

Command gateways now get the same normalized payload through both:

- template variable: `{{payloadJson}}`
- env var: `OPENCLAW_PAYLOAD_JSON`

They also receive convenience env vars:

- `OPENCLAW_SIGNAL_ROUTE_KEY`
- `OPENCLAW_SIGNAL_PHASE`
- `OPENCLAW_SIGNAL_KIND`

That lets native Clawhip routing consume one contract whether the transport is HTTP or shell-command based.

Each `{{name}}` placeholder is replaced by the value in the form that fits its place in the template. The default is the quoted form: the value is shell-escaped, so a shell that reads it sees one word and nothing runs. Every form not listed below gets this default.

A raw reference to the environment variable `OPENCLAW_VALUE_<name>` is used only for an argument of a plain command whose output does not go into a shell. The plain commands are `echo`, `printf`, `curl`, `notify-send`, `jq`, `logger`, `tmux`, `cat` and `tee`. A pipe into `sh`, `bash`, `dash`, `zsh`, `ksh` or `xargs`, or a here-string later in the template, makes the output count as code, and the quoted form is used instead.

Text that a second shell reads again is recognised by the command name, anywhere in the simple command before the placeholder:

- the script argument of a shell (`sh`, `bash`, `dash`, `zsh`, `ksh`, `$SHELL`) given `-c`, also after other options (`bash -euo pipefail -c`) or prefixes (`timeout 5`, `sudo`, `env`, `nice`, `docker exec`);
- the arguments of `ssh`, `su`, `runuser`, `eval`, `trap`, `watch` and `parallel`;
- the subcommands of `tmux` that run a command (`new-session`, `new-window`, `split-window`, `run-shell`, `respawn-pane`);
- the here-string of a shell (`sh <<< ...`).

The value there is escaped for the quotes that surround it in that text. `tmux send-keys` is not in this list, because it types the value. Keywords (`then`, `do`, `{`) and a `$( )` substitution do not hide a command.

A here-document body gets the shell-escaped value, and line breaks in it become spaces. Placeholders inside `$(( ))` are left unchanged.

Not recognised: other interpreters, such as `python -c`, and command names built from variables. Their code gets the quoted form, which is not the plain value there. Print the value with a plain command such as `printf` and read it there.

## Current high-priority route keys

- `session.started`
- `session.finished`
- `session.idle`
- `question.requested`
- `test.started`
- `test.finished`
- `test.failed`
- `pull-request.started`
- `pull-request.created`
- `pull-request.failed`
- `tool.failed`

Generic `tool.started` / `tool.finished` remain available as low-priority fallback signals.

## Noise reduction

- `AskUserQuestion` now emits only the dedicated `question.requested` signal instead of also emitting generic tool lifecycle events.
- OpenClaw now collapses repeated attached-tmux lifecycle bursts before dispatching them to downstream native gateways.
  - `session-start` collapses on `{projectPath, tmuxSession}` for a short burst window.
  - `keyword-detector` (the `UserPromptSubmit` bridge surface) collapses prompt-submitted bursts on `{projectPath, tmuxSession, normalized prompt}`.
  - `stop` / `session-end` collapse on `{projectPath, tmuxSession}` for a short burst window.
- Consumers should prefer `signal.priority === "high"` or explicit `signal.routeKey` filters instead of routing directly on raw hook names.

## Stability notes

- Raw `event` names are preserved for backward compatibility.
- `signal` is the preferred routing surface for new native Clawhip integrations.
- `context` remains a whitelisted subset; internal raw tool input/output are used only to derive normalized signals and are not forwarded in `payload.context`.
