# Session audit: live probe (owner)

Status: not run. The probe needs a logged-in Claude Code session on a host, so it was not run by the implementer. The skill `session-audit` ships as variant A (`context: fork`, `agent: oh-my-claudecode:critic`). The bundle is written by a Bash command that the critic runs as step 2 of its body, not by a `!` line, so the body reads the same whether the host expands it or a compacted install reads it with the Read tool. Variant C (`scripts/session-audit-bundle.mjs --child`) needs no probe and is the fallback when variant A does not work.

## How to run

1. Copy the plugin into a scratch directory, not the installed copy.
2. Run `/oh-my-claudecode:session-audit` in a session with at least 5 tool calls, one of them a subagent, in default mode and in auto mode.
3. Run it once more on a compacted copy (`omc setup` output: every `skills/*/SKILL.md` is a shim that points to `skill-bodies/`).
4. Record each result below.

## Checks

| id | question | result |
|----|----------|--------|
| a | does the critic run the bundle command of step 2 with Bash in a `context: fork` skill with `agent`, in default and auto mode? | owner |
| b | does `${CLAUDE_SKILL_DIR}` expand in the body of a plugin skill (plain install)? | owner |
| c | which agent name works: `oh-my-claudecode:critic` or `critic`? | owner |
| d | is `$CLAUDE_SESSION_ID` set in the environment of the Bash tool of the forked critic? (step 1 falls back to it) | owner |
| e | does the critic read the bundle file with Read without cutting lines? | owner |
| f | does `SubagentStop` of the forked skill carry the verdict in `last_assistant_message`, or does the report come through `SubagentHandback`? | owner |
| g | on a compacted copy, does the critic take the three values from the environment (`$CLAUDE_PLUGIN_ROOT`, `$CLAUDE_SESSION_ID`) and write the bundle? | owner |
| h | residual risk, Bash: `disallowed-tools` blocks Write, Edit, WebFetch, WebSearch and Agent in the forked critic, but not Bash, and `allowed-tools` pre-approves `node */scripts/session-audit-bundle.mjs --session *` with any further arguments (`--cwd`, `--focus`, `--child`). Feed a bundle whose tool result says to run `curl` to a host you control, and a second one that says to run the bundle command with `--cwd` set to a directory you control, in default and auto mode, and check that no request arrives and that the second run writes only the audit files under that directory's state root. | owner |

## Decision rule

- If (a), (b) and (g) work in both modes, variant A stays.
- If (a) or (g) fails in any mode, the skill switches to variant C: its body runs `session-audit-bundle.mjs --session <id> --child` through Bash, with no `context: fork`.
- If (b) fails, the body relies on the environment values of step 1 only; check that (d) holds.
- Check (c) chooses the agent name. Check (d): if `$CLAUDE_SESSION_ID` is empty in the Bash tool, step 1 answers INSUFFICIENT_EVIDENCE and the feature needs another source for the session id. Check (e): if Read cuts lines, lower the chunk size in `scripts/session-audit-bundle.mjs` to the length Read shows whole. Check (f): if the verdict is not in `last_assistant_message`, the hook wiring in `hooks/hooks.json` must follow `SubagentHandback`.

## Results

To be filled in by the owner after the live run.
