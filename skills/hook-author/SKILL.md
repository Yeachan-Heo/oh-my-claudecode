---
name: hook-author
description: Write and debug Claude Code hooks, including OMC plugin hooks. Explains the stdin event, exit codes, JSON output fields, parallel execution and timeouts, and runs a hook on a sample event with scripts/hook-probe.mjs. Explicit invocation only.
metadata:
  credits:
    gate-hook-idea: crush (idea only; no text or code ported)
disable-model-invocation: true
---

# Hook Author

A hook is a command the host runs at a lifecycle event. It reads one JSON event on stdin and answers with its exit code and, optionally, a JSON object on stdout. Write the script, run it on a sample event with the probe, then register it.

This skill does not edit settings. `/update-config` edits `settings.json` on request; `/hooks` only shows the current configuration.

## Contract

- **Input.** One JSON object on stdin: `session_id`, `cwd`, `hook_event_name`, and for tool events `tool_name` and `tool_input`. Other fields depend on the event; read them in the Claude Code hooks reference, do not guess them.
- **Exit 0.** Success. Stdout is parsed as JSON when it holds a JSON object.
- **Exit 2.** Blocking error on events that can block. The reason goes on stderr and the host gives it to the model. JSON on stdout is ignored.
- **Any other non-zero exit.** Non-blocking error. The host continues; stderr shows only in verbose output.
- **Output fields.**
  - `hookSpecificOutput.permissionDecision` (`allow`, `deny`, `ask`) with `permissionDecisionReason` for PreToolUse.
  - `hookSpecificOutput.updatedInput` replaces the whole tool input, so copy every field you keep.
  - `hookSpecificOutput.additionalContext` adds text at exit 0.
  - `continue` and `stopReason` stop processing; `suppressOutput` hides stdout.

## Gate rules

- Default to deny: exit 2 with a one-line reason on stderr. Allow by exiting 0 with no output.
- Hooks for one event run in parallel. A gate must not depend on the order of other hooks or on another hook's result.
- Keep the hook inside its timeout. Each registered hook has a timeout; the host default differs by event, so read it in the hooks reference and pass the same value to `--timeout`. A timed-out hook gives no decision, so a gate must finish inside its timeout.
- Never put a credential in a hook command line, a log line or a state file.

## Debugging

1. Probe the script on a sample event:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/hook-probe.mjs" --event PreToolUse --tool Bash --input '{"command":"rm -rf /"}' --timeout 30 -- node ./guard.mjs
   ```

   The probe prints one JSON object with `exitCode`, `class` (`allow`, `block`, `non_blocking_error`), `timedOut`, `durationMs`, `stdout`, `stderr`, `stdoutJson`, `recognizedFields` and `warnings`. Read `warnings` first: they name the common mistakes (exit 2 with JSON on stdout, non-JSON stdout on exit 0, timeout).
2. Check the real run with `claude --debug-file <path>`, which writes the host's debug log for the session.
3. Start a new session after editing a hook. A running session keeps the hook snapshot it loaded.

## OMC hooks

- Plugin hooks are declared in `hooks/hooks.json` and run through `scripts/run.cjs`. Read that file before adding a hook: the event, matcher and timeout are there.
- `DISABLE_OMC=1` stops every OMC plugin hook; `OMC_SKIP_HOOKS=<names>` skips the named ones (see `docs/HOOKS.md`, "Disabling Hooks").
- Before you blame your own hook for a changed tool call, check the OMC hooks that run on the same event: `pre-tool-enforcer.mjs` can refuse or rewrite a Bash call (`scripts/lib/bash-intercept.mjs`), and content rules (`scripts/lib/content-rules.mjs`) can add text to a tool call or result.

## Rules

- Write each hook as its own file with one job. Keep it short enough to read in one screen.
- Quote the host reference by section name instead of copying it; the reference is the source of truth for field names and defaults.
- A gate that cannot run its check (missing interpreter, unreadable input) exits 2 and says why on stderr.
