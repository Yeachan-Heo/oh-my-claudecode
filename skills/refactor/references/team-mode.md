# Refactor in team mode

Use team mode only when the Phase 4 plan splits into streams that touch disjoint files. If two steps edit the same file, run them in order in one agent.

## Shape

Four executors and one verifier, started through the team skill. The team skill decomposes the task itself from its text, so the Phase 4 stream table is written into that text. Without it the team's plan stage re-decomposes the goal and can give two streams the same file:

```
/oh-my-claudecode:team 4:executor "<refactor goal>

Stream table from the Phase 4 plan, one owner per file:
- A: <ordered plan steps>; owns <files>
- B: <ordered plan steps>; owns <files>
Two streams never edit the same file. Each executor runs only the steps of its own stream."
```

- **Lead (you).** Owns the Phase 4 plan and writes its stream table into the team task text before the team starts. Each stream is an ordered list of plan steps and the files it owns. Two streams never edit the same file.
- **Executors (4).** Each runs Phase 5 for its own stream: edit, `lsp_diagnostics` on its files, its covering tests. An executor reports each step as pass or fail with the command output.
- **Verifier.** The team skill's `team-verify` stage, which it runs with its `verifier` agent after the executors finish. The recipe does not create it. The verifier runs the full covering test set and `verify` on the merged diff, and reports pass or fail with evidence. It does not edit files.

## Merge rules

1. The lead merges a stream only after its executor reports every step passing.
2. A stream that fails stops. Its executor does not continue to its next step, and the lead does not merge it.
3. Other streams finish their own checks. A stream that passed is not reverted because a sibling failed.
4. After all merges, the verifier runs on the combined diff. A verifier failure returns the affected files to Phase 5 for the stream that owns them.
5. The refactor is complete only when the verifier passes on the merged diff.

## Limits

- Team mode does not relax the Phase 3 rules. No tests blocks every stream that touches untested behavior.
- Renames across streams use `lsp_rename` as a preview only. The lead applies the edits in the stream that owns each file.
