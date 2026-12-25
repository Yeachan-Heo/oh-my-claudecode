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

A command gateway template may contain `{{name}}` placeholders. The raw value of each one always travels in the environment variable `OPENCLAW_VAR_<name>`. The text of the command depends on whether the whole template is a simple command.

### Two modes

**Simple command.** The whole template is one plain command. The placeholder becomes a reference to that variable, quoted to match its position: `printf '%s' {{text}}` runs as `printf '%s' "${OPENCLAW_VAR_text}"`. Inside double quotes the bare reference is used; inside single quotes the reference closes the quotes and reopens them. The value is data and is never parsed as shell code. A template is simple only when all of these hold:

- it starts with `curl`, `wget`, `echo`, `printf`, `notify-send`, `logger`, `openclaw` or `clawhip`, or with a script file whose name ends in `.sh`, `.bash`, `.py`, `.js`, `.mjs`, `.cjs`, `.ts`, `.rb` or `.pl`;
- a script file may come directly after `sh`, `bash`, `zsh`, `python`, `python3`, `node`, `bun`, `ruby` or `perl`, with no option between them;
- before the command there may be `NAME=value` assignments;
- outside quotes it has no newline, `;`, `|`, `&`, `(`, `)`, `<` or `#`; a trailing `>` redirect and a trailing `2>&1` are allowed;
- nowhere does it have a backtick, `$(`, or a backslash before the end of a line.

Examples that get the exact value: `curl -d {{payloadJson}}`, `~/.config/tmux/notify.sh {{text}}`, `python3 notify.py -c cfg.toml {{text}}`, `node notify.js -p {{text}}`, `bash ./hook.sh "{{text}}"`.

**Any other template.** The value is cleaned before it is written into the command. Only Unicode letters, combining marks and digits, space, and `. , : _ / @ + = - ? !` are kept; an apostrophe becomes `’` (U+2019); every other character becomes a space. The cleaned value is quoted to match its position: outside quotes and inside double quotes it is wrapped in single quotes, except inside double quotes after an odd number of apostrophes, where it is written bare; inside single quotes it is written bare.

The raw value stays in `OPENCLAW_VAR_<name>`. A command that needs it reads `"$OPENCLAW_VAR_text"` inside double quotes, for example `sh -c 'printf "%s" "$OPENCLAW_VAR_text"'`. The JSON payload is in `OPENCLAW_PAYLOAD_JSON` and in `{{payloadJson}}`.

Examples:

- `sh -c "printf '%s' {{text}}"` gets the cleaned value, so `x; touch /tmp/p` arrives as `x  touch /tmp/p` and nothing runs;
- `printf '%s' {{text}} | cat` gets the cleaned value, because a pipe makes the template not simple;
- `"$(jq -n --arg t {{text}} ...)"` gets the cleaned value, because it contains `$(`.

Cleaning removes shell syntax only. A template that hands the value to an interpreter's code option (`perl -e`, `node -e`, `python3 -c`, `lua -e`) still gives that interpreter the cleaned words as code, so do not write such templates.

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
