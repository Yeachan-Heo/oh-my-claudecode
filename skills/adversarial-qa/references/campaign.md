# Repair campaign (`--campaign`)

Read this file only when the run was started with `--campaign`. It turns the cycle in SKILL.md into a repair campaign across several subsystems. Adapted from the auto-qa campaign procedure in openclaw (MIT): `.agents/skills/auto-qa/SKILL.md`.

## Lanes

- Split the target into subsystem lanes by owner. Run each lane as a `team` task with its own scenario matrix.
- Each lane reads only its own files and its owner's guide before it starts.
- Keep the lanes disjoint. Two lanes that need the same file are merged into one lane.

## Ledger

- Keep the campaign ledger at `.omc/qa/<campaign>/ledger.md`. Append only.
- Each entry records the scenario, the reproduction command, the root cause, the owner of the invariant, the fix commit, the regression check, the review result, and the state: found, reproduced, fixed, reviewed, landed, or rejected.
- Count a broken invariant once, even when several scenarios show it.

## Each fix

Each fix runs in its own git worktree on its own branch (`git worktree add`), so the user's working tree is never edited. Stage only the files named in the ledger row. If a file the fix needs already has uncommitted changes, stop with `BLOCKED` and name that file; do not stash, reset or check it out.

1. Reproduce the failure on the current tree with the exact command from the matrix.
2. Fix the invariant in its owner. Compare callers, callees, and sibling implementations. Remove the obsolete branch; do not add a parallel path, a shim, or a literal that only fits this scenario.
3. Add a regression check that fails before the fix and passes after it.
4. Review the change with the `/oh-my-claudecode:omc-review` skill. The reviewer checks the owner boundary and the sibling implementations, not only the diff size.
5. Before `git push` and `gh pr create`, get explicit user consent for that change. Review the artifacts (command output, logs, traces) for secrets, local paths, and private data, and redact them before they go into the pull request. Then push and open the pull request (`gh pr create`) with a body drafted by the `/oh-my-claudecode:pr` skill, with the matrix row and the redacted artifacts as evidence.

## Landing

- Merge only after explicit user consent for that change, and only with green evidence on the exact head that will merge.
- Report each landed change with its pull request link and the root cause it fixed.
- A change that touches a public contract, persisted state, or a security boundary waits for the owner's decision. Record it in the ledger as `reviewed`, not `landed`.
