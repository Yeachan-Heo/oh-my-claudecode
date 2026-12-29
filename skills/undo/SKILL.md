---
name: undo
description: Show agent changes since a checkpoint; restore chosen files, or the whole tree after confirmation
argument-hint: "[<checkpoint-id>] [--path <file>...]"
disable-model-invocation: true
omc-on-demand: true
---

# Undo

Restore files that an agent changed, using the automatic checkpoints of `omc checkpoint`.

On a plugin-only install, where `omc` is not on PATH, replace the `omc` prefix in every command below with `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs` (the same CLI). If neither form is available, STOP and report the failure.

## Steps

1. List the points with `omc checkpoint list`. Automatic points are labelled `auto t<turn> <session>/<agent>: <prompt>`. Take the id (the first column) of the point whose label starts with the turn to undo, for example `auto t3 `. Use that id in every later command.
2. Show what differs from that point with `omc checkpoint diff <id>`. `M` marks a changed file, `A` a file the point does not hold (created later), `D` a file the point holds that is missing now, and `O` an untracked file a work point left out for its size (it is in the worktree, not in the point; a rollback never removes it). Show this list to the user before anything is restored.
3. Restore only the files the user names: `omc checkpoint rollback <id> --path <file>`. Repeat `--path` for each file. Every other file stays as it is, including the user's later edits to other files.
4. Restore the whole tree only after the user confirms in this conversation, after step 2 listed the files it will change: `omc checkpoint rollback <id> --force`. It restores the files of the point and removes the files that the point lacks and the pre-rollback point holds, so the user's edits to those files are lost. Files the snapshot does not hold (ignored files, untracked secrets such as `.env`) stay, and so do the `O` files: the rollback lists them as left in place.
5. Report the restored, removed and left-in-place paths. Every rollback first writes a `pre-rollback <id>` point, so the undo itself can be undone.

## Rules

- Never run `omc checkpoint rollback <id>` without `--path` before the user confirms step 4. Only `--path` rollbacks run without confirmation.
- A path rollback refuses a path the snapshot does not hold (ignored files, nested repositories, `.omc/`, untracked secrets, and an `O` file the point left out for its size). Report the refusal; do not work around it.
- Outside git, `omc checkpoint` reads the shadow snapshots only when `OMC_AUTO_CHECKPOINT=1` is set in the same shell.
