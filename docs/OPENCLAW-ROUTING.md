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

A template is simple when it has no `$`, backtick, backslash, `<<`, `#`, parentheses or braces outside placeholders. Only a simple template gets exact values.

**Simple template, whole word.** A placeholder outside quotes that is a whole word, or the whole content of `"..."` or `'...'`, gets the exact value as one shell argument (`shellEscapeArg`); the enclosing quotes are replaced by that word. `curl -d {{payloadJson}}`, `notify {{text}}`, `printf '%s' {{text}} | cat` and `echo "{{text}}"` get the exact value.

**Simple template, inside quotes.** A placeholder inside `'...'` or `"..."` with other text gets the cleaned value (see below) with no added apostrophes; the enclosing quotes keep it one word. `MSG='OMC {{text}}' printf '%s'` gives `MSG='OMC x touch /tmp/p' printf '%s'`.

**Simple template, outside quotes but not a whole word.** The placeholder gets the cleaned value in apostrophes: `OUT.{{text}}` gives `OUT.'x touch /tmp/p'`.

**Complex template.** Any other template, including one with `$`, backticks, backslashes, `#`, parentheses, braces or `<<`. Every placeholder gets the cleaned value with each space, `,` and `=` replaced by `_` and no apostrophes, so it is one word at every position: `echo $(date) {{text}}` with `FOO=1 x` gives `echo $(date) FOO_1_x`. A cleaned value that is empty is written as `_`, so the argument does not vanish. A template that contains `((` accepts only a value of digits.

**Refused values.** A placeholder right after a backslash, and a value refused by the `((` rule, make the gateway return an error before any command runs. The error for both cases is `Placeholder {{text}} cannot be placed here safely; use "$OPENCLAW_VAR_text" instead`.

**Cleaned values.** Only Unicode letters and digits, space, and `_ . , : / @ % + = -` are kept; every other character becomes a space, and leading hyphens are removed. A cleaned value contains no quote, `$`, backtick, backslash, `#`, parenthesis, brace or `<`, so it cannot start a command, expansion, comment or quote.

**Raw value.** The raw value, without NUL bytes, is always in `OPENCLAW_VAR_<name>`. Where a command needs the exact value at a position that gets the cleaned value, read `"$OPENCLAW_VAR_<name>"` inside double quotes instead of a placeholder. Examples:

- `sh -c "printf '%s' {{text}}"` gets the cleaned value, so `x; touch /tmp/p` arrives as `x  touch /tmp/p` and nothing runs;
- `printf '%s' {{text}} | cat` gets the exact value as one argument;
- `"$(jq -n --arg t {{text}} ...)"` is complex: it gets `--arg t x__touch_/tmp/p`; use `"$OPENCLAW_VAR_text"` for the exact value.

The JSON payload is in `OPENCLAW_PAYLOAD_JSON` and in `{{payloadJson}}`. The raw value stays in `OPENCLAW_VAR_<name>`; a command that needs it reads `"$OPENCLAW_VAR_text"` inside double quotes, for example `sh -c 'printf "%s" "$OPENCLAW_VAR_text"'`.

Do not put a placeholder where the command reads its argument again as code: `sh -c {{text}}`, `eval {{text}}`, `ssh host {{text}}`, a pipe into a shell (`echo {{text}} | sh`), a here-document read by a shell (`sh <<EOF`), or an interpreter's code option (`perl -e`, `node -e`, `python3 -c`, `lua -e`). Such a command runs the value. Commands that evaluate a value as arithmetic (`let`, `[[ ... -eq ... ]]`, `declare -i`) run an array subscript in it too, so they must not take a placeholder either. Read `"$OPENCLAW_VAR_<name>"` inside them instead. Cleaning removes shell syntax only; it does not make code safe.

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
