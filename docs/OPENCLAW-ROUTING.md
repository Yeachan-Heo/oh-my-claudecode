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

Each `{{name}}` placeholder is replaced by its value. A value made only of the characters `A-Z`, `a-z`, `0-9`, `_`, `.`, `/` and `:`, with `-` allowed after the first character, is inserted as it is; any other value is shell-escaped and inserted as one word. Neither rule changes what the program does with the word: `curl -d` reads `@file` as the content of a file whatever the characters of the value, so send a request body with `--data-raw`.

Write the placeholder without quotes around it. A template that puts a placeholder inside quotes, in a comment, after a backslash or a quote, or after `$(...)`, `${...}` (other than a plain `${NAME}`, which is a normal word), `$'`, a backtick, a here-doc, `((`, `[` or `[[` is refused: the gateway returns an error, runs nothing, and writes one line to stderr that names the gateway. Only keys that OMC supplies are checked; a key the gateway does not supply (for example a Go template `{{end}}`) stays literal.

Shell escaping protects only the shell that reads the template itself, not the shell that reads the text inside it. These unquoted forms still hand the value to a second shell, which parses it again, so a value from untrusted content runs there: `echo {{instruction}} | sh`, `eval echo {{instruction}}`, `ssh host mycmd {{instruction}}`, `tmux send-keys {{instruction}} Enter`. Do not use them with untrusted values.

Examples for a curl gateway:

```
curl --data-raw {{instruction}} http://localhost:8080/hook
curl -H 'Content-Type: application/json' --data-raw {{payloadJson}} http://localhost:8080/hook
```

`--data-raw` sends the value as typed, including a value that starts with `@`; `-d` and `--data` read `@file` as the content of a file.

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
