---
name: guard
description: Session guard. Careful mode asks before destructive Bash commands; freeze refuses Write and Edit outside one directory. Manual only.
argument-hint: "[dir|careful|unfreeze|off|status]"
disable-model-invocation: true
---

# Guard

Run the session guard CLI for the current Claude Code session. It sets a state that the PreToolUse hook reads only when `OMC_SESSION_GUARD=1` is set in the environment that starts Claude Code, so the switch must be set before the session starts. The state covers this session only.

## Procedure

1. Run the CLI with the user's argument, each word of it quoted as its own shell word:

   `node "${CLAUDE_PLUGIN_ROOT:-${OMC_PLUGIN_ROOT}}/scripts/session-guard-cli.mjs" <argument words>`

   Arguments: `<dir>` or `guard <dir>` (careful mode and freeze to that directory), `careful`, `freeze <dir>`, `unfreeze`, `off`, `status`.
2. Exit code 0: report the printed lines, including the resolved directory. If a line starts with `WARNING:`, say that the guard is not active: the hook enforces nothing until `OMC_SESSION_GUARD=1` is set where Claude Code starts and the session is restarted. Do not say the guard is active.
3. Non-zero exit: do not say the guard is active. Show the error and stop.
4. No argument: run `careful` only, then ask the user which directory to freeze. Do not guess one.
5. Run `unfreeze` or `off` only when the user asks for it.

The guard prevents mistakes. It does not stop a model that runs the CLI itself.
