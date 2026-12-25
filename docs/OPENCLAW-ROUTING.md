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

A command gateway template may contain `{{name}}` placeholders. The raw value of each one always travels in the environment variable `OPENCLAW_VAR_<name>`. The text of the command depends on whether the shell reads the template a second time as code.

### Two modes

**Ordinary template.** The placeholder becomes a reference to that variable, quoted to match its position: `printf '%s' {{text}}` runs as `printf '%s' "${OPENCLAW_VAR_text}"`. Inside double quotes the bare reference is used; inside single quotes the reference closes the quotes and reopens them. The value is data and is never parsed as shell code.

**Template read again as code.** The whole template is checked once. It is in this mode when it contains any of these, anywhere:

- a shell word (`sh`, `bash`, `zsh`, `dash`, `ash`, `ksh`, `csh`, `tcsh`, `fish`) that is not followed by a script file. A word after it that starts with `-` or `<` is not a script file, so `sh -c` and `sh <<EOF` switch the mode, while `bash ./hook.sh` does not;
- `ssh`, `eval`, `su`, `sudo`, `doas`, `runuser`, `xargs`, `watch`, `flock`, `parallel`, `tmux`, `screen`, `osascript`, `awk`, `gawk`, `mawk` or `cmd`;
- `powershell` or `pwsh`, unless `-File` follows;
- `python` (any version), `node`, `nodejs`, `deno`, `bun`, `perl`, `ruby` or `php` with a code option (`-c`, `-e`, `-r`, `-p`, `--eval` or `eval`, also in a cluster such as `-pe`);
- `$SHELL`, a here-document (`<<`, not `<<<`) or arithmetic `$((`.

A command word counts at the start of the template, after whitespace, or after `/`, `\`, a quote, a backtick, `(`, `;`, `|` or `&`. A `.exe` suffix and letter case do not matter.

In this mode the value is cleaned before it is written into the command text. Only Unicode letters and digits, space and `. , : _ / @ + = -` are kept. Every other character, including a newline, `%` and `!`, becomes a space. Outside quotes the cleaned value is wrapped in single quotes; inside double or single quotes it is written as it is. A cleaned value is harmless however many times it is read, so the position in the template does not decide safety. Inside a here-document body the quotes are kept as literal text, so the value there appears with its single quotes.

The raw value stays in `OPENCLAW_VAR_<name>`. A command that needs it can read it in quotes, for example `sh -c 'printf "%s" "$OPENCLAW_VAR_text"'`.

Examples:

- `sh -c "printf '%s' {{text}}"` passes the cleaned value, so `x; touch /tmp/p` arrives as `x  touch /tmp/p` and nothing runs;
- `bash ./hook.sh "{{text}}"` passes the exact value to the script, because a script file follows `bash`;
- `"$(jq -n --arg t {{text}} ...)"` passes the exact value, because no word of the list appears.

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
