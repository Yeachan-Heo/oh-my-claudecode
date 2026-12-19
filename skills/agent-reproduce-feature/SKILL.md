---
name: agent-reproduce-feature
description: "Reproduce an existing Codex or Claude Code feature in the current project: choose a reference agent, capture HTTP request bodies, prompts, tool schemas, terminal output and local state, then implement the matching behavior."
metadata:
  credits:
    source: qwen-code
    url: "https://github.com/QwenLM/qwen-code"
    license: Apache-2.0
disable-model-invocation: true
---

# Agent Reproduce Feature

## Purpose

Use this skill to turn an observed feature from a reference agent into an implementation task for the current project. The workflow treats the current session as the outer harness and runs a nested reference agent process as the program under test.

Default target repo: the current working directory. Use a user-specified path only when the user explicitly provides one.

This skill does not call `omc ask`: that command returns an answer, not an HTTP trace. This is an explicit exception to the rule in the `ask` skill.

## Requirements

- `tmux` for terminal capture.
- `mitmproxy` (`mitmdump` on `PATH`) for HTTP capture. Trust its CA as described in `references/capture-workflow.md`.
- The CLI of the selected reference agent: `codex` or `claude`.

## Reference Agent Selection

Start by selecting exactly one reference agent:

- `codex`: use nested Codex as the reference implementation.
- `claude-code`: use nested Claude Code as the reference implementation.

If the user did not choose one, ask once before capture. Then discover the local commands instead of assuming them:

```sh
command -v codex || true
command -v claude || command -v claude-code || true
```

Record the selected adapter in the run notes or scenario:

```json
{
  "reference_agent": "codex",
  "reference_interactive_command": "codex",
  "reference_headless_command": "codex exec",
  "target_agent": "current-project",
  "target_repo": "."
}
```

## Workflow

1. Define the feature surface in one sentence: command, trigger, expected UI/output, and a minimal prompt that exercises it.
2. Select `codex` or `claude-code` as the reference agent and discover its local launch command.
3. Inspect the target repo enough to identify the likely module boundaries and the project's own launch command before changing code.
4. Run the nested reference agent against the feature with capture enabled:
   - Local state capture via `scripts/capture_state.py` before and after the
     scenario.
   - HTTP/body capture via `scripts/run_with_mitm.sh`.
   - Terminal capture via `scripts/run_tmux_capture.sh` when the feature is interactive or TUI-visible.
   - Make each capture its own run: HTTP and terminal capture are separate runs, because `run_with_mitm.sh` sends the child's stdout and stderr to files, which hides a TUI.
   - Headless/non-interactive execution when the feature has a stable command-line path.
5. Extract behavioral facts from the trace:
   - system/developer prompt deltas relevant to the feature
   - request body shape, including `messages`, `tools`, `functions`, schemas, tool choice, model settings
   - visible terminal states and command output
   - local agent state changes, file edits, exit status, and error paths
6. Implement the smallest compatible behavior in the target project using its existing patterns.
7. Add focused tests or a reproducible smoke command.
8. Hand off to the `agent-reproduce-align` skill when implementation exists and parity needs iteration.

Read `references/capture-workflow.md` before running capture for the first time in a session.

## Capture Defaults

Prefer a fresh output directory per run:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
mkdir -p .omc/repro-runs/slash-command-baseline
"$H/scripts/run_with_mitm.sh" \
  .omc/repro-runs/slash-command-baseline \
  -- codex exec "exercise the Codex feature here"
```

For Claude Code, use the discovered headless command if available; otherwise use tmux:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
"$H/scripts/run_tmux_capture.sh" \
  .omc/repro-runs/slash-command-claude \
  claude
```

Without `REPRO_TMUX_KEEP_SESSION=1` the command runs for `REPRO_TMUX_SETTLE_SECONDS` (2 seconds by default), the pane is captured once, and the session is killed. That is a snapshot of the startup screen, not an interactive session. For an interactive session, use the keep-session form below.

For interactive slash commands or terminal rendering, use tmux. The script kills its tmux session when it exits. For multi-step capture, where you send keys, inspect output, and capture again, keep the session with `REPRO_TMUX_KEEP_SESSION=1`; `tmux-session.txt` then lists the attach, capture, and kill commands:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
REPRO_TMUX_KEEP_SESSION=1 "$H/scripts/run_tmux_capture.sh" \
  .omc/repro-runs/slash-command-tui \
  codex
```

`run_tmux_capture.sh` refuses to run inside a provider session (`OMC_PROVIDER` set) with exit code 3. Run it from the main session.

Generated files for tmux are listed in `references/capture-workflow.md`. The mitm script sets common proxy and CA variables for Node, Python, and curl-based CLIs. If TLS fails, read the certificate notes in `references/capture-workflow.md` and fix trust before interpreting missing traffic as product behavior.

Capture reference-agent state before and after a run:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-feature" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-feature"; do [ -d "$H/scripts" ] && break; H=; done
"$H/scripts/capture_state.py" \
  snapshot .omc/repro-runs/slash-command-baseline/state-before \
  --agent codex

# Run the reference scenario here.

"$H/scripts/capture_state.py" \
  snapshot .omc/repro-runs/slash-command-baseline/state-after \
  --agent codex

"$H/scripts/capture_state.py" \
  diff \
  .omc/repro-runs/slash-command-baseline/state-before \
  .omc/repro-runs/slash-command-baseline/state-after \
  --out-dir .omc/repro-runs/slash-command-baseline/state-diff
```

`--agent codex` snapshots `${CODEX_HOME:-~/.codex}`. Use `--agent claude-code` to snapshot Claude Code's state directory, `${CLAUDE_CONFIG_DIR:-~/.claude}`.
Use `--root PATH` only for a custom state directory or tests.

## Source Rules

- Compare the contract of the reference agent, not its literal text. Copy the minimum behavior, schema, or test that the feature needs.
- Treat captured traces and state diffs as sensitive local artifacts. Redact tokens and account data before any excerpt goes into a tracked file.
- When a capture has no traffic, first check that the mitm CA is trusted by the CLI (see `references/capture-workflow.md`, Certificate Trust). Only then read the empty capture as product behavior.

## Implementation Rules

- Do not copy all captured prompt text into the project. Convert it into the minimum behavior, schema, or test needed.
- Treat captured request bodies as sensitive local artifacts. Redact tokens before saving examples into docs, commits, issues, or PRs.
- Treat state diffs as sensitive local artifacts too. The state tool redacts
  common token shapes and omits content for sensitive paths, but review
  `state-diff.md` before copying any excerpt into a tracked file.
- Keep the first implementation narrow: one feature, one trigger path, one observable parity target.
- Prefer compatibility tests that assert behavior over brittle tests that assert exact prompt wording.
- If a captured schema reveals a stable public contract, encode that contract as a typed structure or fixture in the project.

## Done Criteria

- A baseline reference-agent trace exists under `.omc/repro-runs/` or an equivalent ignored/local path.
- Reference-agent state changes are captured or explicitly marked as not
  relevant for the scenario.
- The project contains a focused implementation and at least one verification path.
- Any user-visible command behavior is documented in the project if it already documents similar features.
- The next parity step can be run by the `agent-reproduce-align` skill without re-discovering the setup.
