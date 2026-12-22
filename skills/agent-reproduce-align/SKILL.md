---
name: agent-reproduce-align
description: "Align the current project with a reference agent (codex or claude-code) after a feature exists: run both under one scenario, capture HTTP and terminal traces, compare request bodies, tool schemas and outputs, then iterate until the observable contract matches."
metadata:
  credits:
    source: qwen-code
    url: "https://github.com/QwenLM/qwen-code"
    license: Apache-2.0
disable-model-invocation: true
---

# Agent Reproduce Align

## Purpose

Use this skill when the project already has a candidate implementation and needs evidence-based parity with a selected reference agent: `codex` or `claude-code`. The goal is not byte-for-byte equality; it is matching the observable contract that matters for the feature.

Default target repo: the current working directory. Use a user-specified path only when the user explicitly provides one.

## Reference Agent Selection

Use the same reference agent selected during `agent-reproduce-feature`. If the earlier choice is unavailable, ask once and record the answer in the scenario or run notes.

## Workflow

1. Re-state the parity target:
   - feature name and trigger
   - selected reference agent
   - one baseline prompt or interaction script
   - acceptable differences
   - must-match fields
2. Run the reference agent and the target project in separate capture directories with the same scenario.
3. Capture the selected reference agent's local state before and after the
   reference run when state may affect parity.
4. Normalize traces with `scripts/normalize_trace.py`.
5. Compare normalized traces with `scripts/compare_traces.py`.
6. Inspect differences in this order:
   - reference-agent state changes that explain behavior
   - missing tool/function names
   - schema shape and required fields
   - model settings and response mode
   - prompt role/order differences that affect behavior
   - terminal-visible output and exit status
7. Patch the target project, rerun the smallest failing scenario, and repeat.
8. Preserve only redacted minimal fixtures in the repo.

Read `references/alignment-workflow.md` before the first comparison pass.

## Common Commands

Normalize:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-align" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-align"; do [ -d "$H/scripts" ] && break; H=; done
"$H/scripts/normalize_trace.py" \
  .omc/repro-runs/reference/http.jsonl \
  > .omc/repro-runs/reference/normalized.json
```

Compare:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-align" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-align"; do [ -d "$H/scripts" ] && break; H=; done
"$H/scripts/compare_traces.py" \
  .omc/repro-runs/reference/normalized.json \
  .omc/repro-runs/target/normalized.json
```

Run a paired shell scenario:

```sh
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/agent-reproduce-align" "${OMC_PLUGIN_ROOT:-}/skills/agent-reproduce-align"; do [ -d "$H/scripts" ] && break; H=; done
REPRO_REFERENCE_AGENT=codex \
"$H/scripts/run_pair_capture.sh" \
  .omc/repro-runs/slash-help \
  "codex exec '/help'" \
  "<target-cli> exec '/help'"
```

Both commands run the same scenario: replace `<target-cli>` with the command of the project under test, which takes the same prompt as the reference. A test-suite command captures nothing of that scenario.

For Claude Code, set `REPRO_REFERENCE_AGENT=claude-code` and replace the first
command with the discovered Claude Code command. When `REPRO_REFERENCE_AGENT`
is set, the paired runner writes `reference/state-before`,
`reference/state-after`, and `reference/state-diff`. Use the paired runner only
when shell quoting is simple. For interactive slash commands, run the two
captures manually with tmux so each side can receive the same keystrokes. Use
`REPRO_REFERENCE_STATE_ROOT=/tmp/some-root` only for tests or custom state
directories.

`run_pair_capture.sh` refuses to run inside a provider session (`OMC_PROVIDER` set) with exit code 3. Run it from the main session.

## Comparison Rules

- Compare contracts before wording. Exact prompt text is usually implementation detail.
- Treat absent schemas, wrong required fields, or wrong argument names as high-signal failures.
- Treat output ordering as significant only when the user-visible workflow depends on it.
- Do not chase provider-specific endpoints, model names, IDs, timestamps, token counts, or ephemeral headers unless the feature depends on them.
- Do not chase every local state write. Treat state diffs as explanatory
  evidence unless the feature contract requires a particular config, memory, or
  permission side effect.
- Stop when the target project passes the user-visible scenario and the remaining trace differences are documented as intentional.

## Done Criteria

- Reference-agent and target traces for the same scenario exist locally.
- Reference-agent state diff exists or state capture is documented as
  irrelevant for the scenario.
- The normalized comparison has no unexplained must-match differences.
- The target project's tests or smoke commands cover the fixed behavior.
- Any remaining mismatch is written down in the task notes or the project docs when it affects users.
