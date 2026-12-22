# Validation lanes for the final story

Optional, for the final story: once its work is done and before its checkpoint, `omc ultragoal validation-plan --json`
lists the risk level, the lanes (`unit`, `types-lint`, `qa`, `code-review`, `architect-review`) and the changed paths.
Its lanes are added to the gates above, never instead of them: a level that returns only `qa` does not waive the
code-review, architect or ai-slop-cleaner gates. A docs-only change needs `qa`; a change under auth, migrations, data
deletion, public API or hook files needs all five. Pass `--risk` only to raise the level. If the plan carries a `note`,
no commit was counted (HEAD is already on the default branch): rerun it with `--base <commit before the story>`.
