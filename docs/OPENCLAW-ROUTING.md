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

## Command gateway placeholders

A command gateway template may contain `{{name}}` placeholders. The raw value of each one always travels in the environment variable `OPENCLAW_VAR_<name>`, without NUL bytes. Where the placeholder stands decides how its value is written into the command.

### Placeholder positions

**Outside quotes.** The whole value is one shell argument, quoted the way `shellEscapeArg` quotes it, so it arrives unchanged. `curl -d {{payloadJson}}`, `notify {{text}}`, `printf '%s' {{text}} | cat` and `timeout 5 curl -d {{payloadJson}}` all get the exact value.

**Inside quotes, and outside quotes in the special places below.** The value is cleaned before it is written into the command. Only Unicode letters, combining marks and digits, space, and `. , : _ / @ + = - ? !` are kept; an apostrophe becomes `’` (U+2019); every other character becomes a space. The special places are: inside a backtick, inside a comment (a `#` at the start of a word, outside quotes), right after a backslash, and anywhere in a template that has a here-document (`<<`, not `<<<`), `$'`, or a `${...}` other than `${name}`.

Examples that get the exact value: `curl -d {{payloadJson}}`, `~/.config/tmux/notify.sh {{text}}`, `python3 notify.py -c cfg.toml {{text}}`, `node notify.js -p {{text}}`, `bash ./hook.sh {{text}}`.

**Quoting of the cleaned value.** Outside quotes, and inside double quotes, it is wrapped in single quotes, except inside double quotes after an odd number of apostrophes, where it is written bare. Inside single quotes it is written bare.

The raw value stays in `OPENCLAW_VAR_<name>`. A command that needs it reads `"$OPENCLAW_VAR_text"` inside double quotes, for example `sh -c 'printf "%s" "$OPENCLAW_VAR_text"'`. The JSON payload is in `OPENCLAW_PAYLOAD_JSON` and in `{{payloadJson}}`.

Examples:

- `sh -c "printf '%s' {{text}}"` gets the cleaned value, so `x; touch /tmp/p` arrives as `x  touch /tmp/p` and nothing runs;
- `printf '%s' {{text}} | cat` gets the exact value as one argument, because the placeholder is outside quotes;
- `"$(jq -n --arg t {{text}} ...)"` gets the exact value as one argument: inside `$( )` the placeholder is outside quotes.

Do not put a placeholder where the command reads its argument again as code: `sh -c {{text}}`, `eval {{text}}`, `ssh host {{text}}`, a pipe into a shell (`echo {{text}} | sh`), or an interpreter's code option (`perl -e`, `node -e`, `python3 -c`, `lua -e`). Such a command runs the value. Inside it, read `"$OPENCLAW_VAR_<name>"` instead. Cleaning removes shell syntax only; it does not make code safe.

The check reads the literal template text only. A command that the shell builds at run time is not inspected.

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
