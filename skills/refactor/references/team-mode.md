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

The team edits the shared checkout by default. Worktree-backed workers are opt-in (see `docs/TEAM-WORKTREE-MODE.md`), and this recipe does not depend on them.

- **Lead (you).** Owns the Phase 4 plan and writes its stream table into the team task text before the team starts. Each stream is an ordered list of plan steps and the files it owns. Two streams never edit the same file.
- **Executors (4).** Each runs Phase 5 for its own stream: edit, `lsp_diagnostics` on its files, its covering tests. An executor reports each step as pass or fail with the command output.
- **Verifier.** The team skill's `team-verify` stage, which it runs with its `verifier` agent after the executors finish. The recipe does not create it. The verifier runs the full covering test set and `verify` on the shared checkout, and reports pass or fail with evidence. It does not edit files.

## Stream rules

Each stream's edits are already in the shared checkout, and nothing is copied back from a stream.

1. The lead accepts a stream only after its executor reports every step passing.
2. A stream that fails stops. Its executor does not start its next step. It restores only the files it edited in the failing step, with the edit tool, and never a file another stream owns. The lead does not accept the stream.
3. Other streams finish their own checks. A stream that passed is not reverted because a sibling failed.
4. After every stream has finished or stopped, the verifier runs on the shared checkout. A verifier failure is a new Phase 5 step that the lead runs in order with one agent, on the files that failed. Do not let the team skill's `team-fix` stage run on these files: it assigns fixes without the stream ownership above, so two fixes could edit the same file.
5. The refactor is complete only when every stream is accepted and the verifier passes on the shared checkout. A stream that is not accepted stays open until the lead resolves it.

## Limits

- Team mode does not relax the Phase 3 rules. No tests blocks every stream that touches untested behavior.
- Renames across streams use `lsp_rename` as a preview only. The lead applies the edits in the stream that owns each file.
