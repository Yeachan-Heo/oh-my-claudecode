# Content rules: exit-code probe (owner)

Status: not run. The probe needs a logged-in Claude Code session on a host, so the implementer did not run it. Until it runs, the `exit_code` key reads the code from the PostToolUse result text (`Exit code N`), as the Bash output of the host has it. If the probe shows that a failing command reaches only PostToolUseFailure, the exit code must be read from the failure payload instead (see the decision rule).

## How to run

1. Copy the plugin into a scratch directory, not the installed copy, and use a scratch `HOME`.
2. Add these hooks to a settings file for that session (the log file is a scratch path):

   ```json
   {
     "hooks": {
       "PostToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "node <scratch>/scripts/content-rules-probe-log.mjs <scratch>/probe.jsonl" }] }],
       "PostToolUseFailure": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "node <scratch>/scripts/content-rules-probe-log.mjs <scratch>/probe.jsonl" }] }]
     }
   }
   ```

3. In the session, ask the agent to run `bash -c 'echo a; exit 1'` with the Bash tool, and then `bash -c 'echo a; exit 0'`.
4. Read `probe.jsonl`. Each line holds the event, the tool, the result shape, the result keys, whether the text carries `Exit code N`, whether the failure payload (`error`) carries `Exit code N` (`error_exit_code_text`), and the failure payload shape. The file never holds the result text.
5. Record the result in the table below.

## Checks

| id | question | result |
|----|----------|--------|
| a | for `exit 1`, does a PostToolUse line with `exit_code_text: true` arrive? | owner |
| b | for `exit 1`, does a PostToolUseFailure line arrive instead, with no PostToolUse line? | owner |
| c | for `exit 0`, does a PostToolUse line arrive with `exit_code_text: false`? | owner |
| d | for `exit 1`, does a PostToolUseFailure line arrive with `error_exit_code_text: true`? | owner |

## Decision rule

- If (a) holds and (b) does not, the default stays: `exit_code` reads the PostToolUse text.
- If (b) holds and (a) does not, `exit_code` must also be read in `scripts/post-tool-use-failure.mjs` from the failure payload, and `on: tool-output` rules with `exit_code` must also be attached there. That is a follow-up change, not part of this step.

## Results

To be filled in by the owner after the live run.
