# Session audit: live probe (owner)

Status: not run. The probe needs a logged-in Claude Code session on a host, so it was not run by the implementer. The skill `session-audit` ships as variant A (`context: fork`, `agent: oh-my-claudecode:critic`). Variant C (`scripts/session-audit-bundle.mjs --child`) needs no probe and is the fallback when variant A does not work.

## How to run

1. Copy the plugin into a scratch directory, not the installed copy.
2. Add a probe skill next to it with `context: fork`, `agent: oh-my-claudecode:critic`, and this line in the body:

   `` !`node "${CLAUDE_SKILL_DIR}/../../scripts/session-audit-bundle.mjs" --session ${CLAUDE_SESSION_ID}` ``

3. Run it in a session with at least 5 tool calls, one of them a subagent, in default mode and in auto mode.
4. Record each result below.

## Checks

| id | question | result |
|----|----------|--------|
| a | does the `!` line run in a `context: fork` skill with `agent`, in default and auto mode? | owner |
| b | does `${CLAUDE_SKILL_DIR}` expand inside the `!` line of a plugin skill? | owner |
| c | which agent name works: `oh-my-claudecode:critic` or `critic`? | owner |
| d | does `Bash` in `disallowed-tools` block the `!` line? | owner |
| e | does the critic read the bundle file with Read without cutting lines? | owner |
| f | does `SubagentStop` of the forked skill carry the verdict in `last_assistant_message`, or does the report come through `SubagentHandback`? | owner |

## Decision rule

- If (a) and (b) work in both modes, variant A stays.
- If (a) or (b) fails in any mode, the skill switches to variant C: its body runs `session-audit-bundle.mjs --session <id> --child` through Bash, with no `context: fork`.
- Check (c) chooses the agent name. Check (d): if `Bash` does not block the `!` line, add `Bash` to `disallowed-tools`. Check (e): if Read cuts lines, lower the chunk size in `scripts/session-audit-bundle.mjs` to the length Read shows whole. Check (f): if the verdict is not in `last_assistant_message`, the hook wiring in `hooks/hooks.json` must follow `SubagentHandback`.

## Results

To be filled in by the owner after the live run.
