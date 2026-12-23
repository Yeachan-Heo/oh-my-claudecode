# Capture Workflow Reference

<!-- Adapted from qwen-code (Apache-2.0), modified; see NOTICE-qwen-code.md. -->

This skill follows the nested-agent pattern: run the original tool under a harness, capture the real request bodies and tool schemas, implement the substitute, then compare traces.

## Local Roles

- Outer harness: the current agent session.
- Reference program: a nested `codex`, `claude`, or `claude-code` command that demonstrates the feature.
- Target program: the project in the current working directory unless the user explicitly provides another path.
- Capture layer: local state snapshots, `mitmdump`, and terminal transcript
  capture.

## Reference Adapters

Select one reference adapter before capture:

| Adapter       | Interactive command       | Headless command                                       |
| ------------- | ------------------------- | ------------------------------------------------------ |
| `codex`       | `codex`                   | `codex exec "<prompt>"`                                |
| `claude-code` | `claude` or `claude-code` | Discover locally; if unavailable, use tmux interaction |

Do not assume Claude Code's exact non-interactive flags. Check `claude --help` or `claude-code --help` in the user's environment and record the command used.

## Choosing Execution Mode

Use non-interactive/headless mode when:

- the feature has a stable CLI entrypoint
- output can be asserted from stdout/stderr/files
- request bodies are the primary evidence

Use tmux when:

- the feature depends on slash-command input, readline behavior, or a TUI state
- screen output matters
- you need to send multiple keystroke batches

Use both when a feature has model calls and visible terminal state.

## State Capture

Run a state snapshot before and after the reference scenario. Run the before snapshot, the scenario, and the after snapshot as separate commands: each block resolves `H` itself, because a shell variable does not survive from one command to the next.

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
[ -n "$H" ] || { echo "agent-reproduce-feature scripts not found: set CLAUDE_SKILL_DIR or OMC_PLUGIN_ROOT" >&2; exit 1; }
"$H/scripts/capture_state.py" \
  snapshot OUT_DIR/state-before --agent codex
```

Run the reference scenario here, as a separate command.

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
[ -n "$H" ] || { echo "agent-reproduce-feature scripts not found: set CLAUDE_SKILL_DIR or OMC_PLUGIN_ROOT" >&2; exit 1; }
"$H/scripts/capture_state.py" \
  snapshot OUT_DIR/state-after --agent codex
```

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
[ -n "$H" ] || { echo "agent-reproduce-feature scripts not found: set CLAUDE_SKILL_DIR or OMC_PLUGIN_ROOT" >&2; exit 1; }
"$H/scripts/capture_state.py" \
  diff OUT_DIR/state-before OUT_DIR/state-after \
  --out-dir OUT_DIR/state-diff
```

Default state roots:

| Adapter       | State root  |
| ------------- | ----------- |
| `codex`       | `${CODEX_HOME:-~/.codex}` (`CODEX_HOME` is read first) |
| `claude-code` | `${CLAUDE_CONFIG_DIR:-~/.claude}` |

Generated files:

- `state-manifest.json`: file metadata plus redacted text for safe small text
  files.
- `state-diff.md`: model-readable summary of added, removed, and modified
  files.
- `state-diff.json`: machine-readable equivalent.

The snapshot tool records symlinks but does not follow them. It emits only
metadata, without content hashes, for paths that look like auth, token, session,
history, cache, log, or credential files. Review the Markdown before putting
any state diff into a tracked artifact.

## HTTP Capture

Install mitmproxy if needed:

```sh
python -m pip install --user mitmproxy
```

Run a command under capture:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
[ -n "$H" ] || { echo "agent-reproduce-feature scripts not found: set CLAUDE_SKILL_DIR or OMC_PLUGIN_ROOT" >&2; exit 1; }
"$H/scripts/run_with_mitm.sh" OUT_DIR -- COMMAND ARG...
```

Generated files:

- `mitm.log`: mitmdump process log
- `http.jsonl`: redacted request/response records
- `command.stdout`, `command.stderr`, `command.exit`: child process result
- `env.txt`: capture metadata. Flag values, `NAME=value` pairs whose name contains a credential word, and `Name: value` headers with a credential name are replaced by `<redacted>`. Inline JSON in an argument (for example `-d '{"api_key":"x"}'`) and `curl -u user:pass` are not redacted; keep such secrets out of the wrapped command.

The script sets:

- `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`
- `NODE_EXTRA_CA_CERTS`
- `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`
- `REPRO_CAPTURE_OUT`

The default CA path is `~/.mitmproxy/mitmproxy-ca-cert.pem`. Some CLIs ignore one or more of these variables; if `http.jsonl` is empty, verify proxy support before changing project code.

## Certificate Trust

mitmproxy intercepts TLS with its own CA. The wrapped CLI must trust that CA; otherwise it refuses the connection and the capture stays empty.

1. Create the CA once: run `mitmdump` a single time and stop it. It writes `~/.mitmproxy/mitmproxy-ca-cert.pem`.
2. Set `MITMPROXY_CA_FILE` when the PEM lives elsewhere. `run_with_mitm.sh` passes that file as `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, and `REQUESTS_CA_BUNDLE`.
3. If the CLI still fails the TLS handshake, use its own CA setting for the runtime it is built on.
4. Do not turn off certificate verification in the CLI under test to make a capture work. Trust the CA instead.
5. Read the trace as product behavior only after the handshake succeeds and requests appear in `http.jsonl`.

`run_with_mitm.sh` keeps upstream certificate verification on. `REPRO_MITM_INSECURE=1` turns it off for a local debugging run only. Never set it on a network you do not trust: the capture then carries the real API credentials over an unverified connection.

## Terminal Capture

Run:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
[ -n "$H" ] || { echo "agent-reproduce-feature scripts not found: set CLAUDE_SKILL_DIR or OMC_PLUGIN_ROOT" >&2; exit 1; }
"$H/scripts/run_tmux_capture.sh" OUT_DIR COMMAND ARG...
```

Generated files:

- `tmux-pane.txt`: captured pane contents
- `tmux-session.txt`: the session name; with `REPRO_TMUX_KEEP_SESSION=1`, also the attach, capture, and kill commands
- `command.txt`: the launched command

The script kills the tmux session when it exits, unless `REPRO_TMUX_KEEP_SESSION=1` is set. Set it for multi-step capture, where the outer agent sends keys, inspects output, and captures again. Kill the session after use, using the name in `tmux-session.txt`:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
[ -n "$H" ] || { echo "agent-reproduce-feature scripts not found: set CLAUDE_SKILL_DIR or OMC_PLUGIN_ROOT" >&2; exit 1; }
REPRO_TMUX_KEEP_SESSION=1 "$H/scripts/run_tmux_capture.sh" OUT_DIR COMMAND ARG...
tmux kill-session -t SESSION_NAME
```

## What To Extract

From HTTP records:

- model name and model settings
- system/developer message fragments that explain the feature
- user-visible command mapping
- tool/function schema names, descriptions, and JSON schemas
- response format or streaming protocol details

From terminal records:

- exact slash command syntax and completion behavior
- visible state transitions
- error text and recoverable failure paths
- whether the feature is synchronous, streaming, or backgrounded

From state diffs:

- added or modified config files
- permission, MCP, memory, or preference stores touched by the scenario
- state changes that explain later behavior but were not visible in HTTP or
  terminal output

## Redaction

Never commit raw traces. Before moving examples into docs or tests, remove:

- authorization headers and API keys
- user-specific paths
- unrelated prompt content
- private repository names and issue content
- full request bodies that are not needed for the feature contract
- state diff content that could expose account, prompt, session, or credential
  data
