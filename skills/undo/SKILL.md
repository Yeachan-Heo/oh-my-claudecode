---
name: undo
description: Show what agents changed since an automatic checkpoint; restore chosen files, or the whole tree after confirmation
argument-hint: "[<checkpoint-id> | --turn <n>] [--path <file>...]"
---

# Undo

Restore files that an agent changed, using the automatic checkpoints of `omc checkpoint`.

## Steps

1. List the points with `omc checkpoint list`. Automatic points are labelled `auto t<turn> <session>/<agent>: <prompt>`. Pick the point of the turn to undo, or name the turn with `--turn <n>`.
2. Show what differs from that point with `omc checkpoint diff <id>`. Show the paths to the user before anything is restored.
3. Restore only the files the user names: `omc checkpoint rollback <id> --path <file>`. Repeat `--path` for each file. Every other file stays as it is, including the user's later edits to other files.
4. Restore the whole tree only after the user confirms in this conversation: `omc checkpoint rollback <id> --force`. It discards every change since the point, the user's own edits included. Name the paths from step 2 that the agent did not change before asking.
5. Report the restored paths. Every rollback first writes a `pre-rollback <id>` point, so the undo itself can be undone.

## Rules

- A path rollback refuses a path the snapshot does not hold (ignored files, nested repositories, `.omc/`, and untracked secret-looking files such as `.env`). Report the refusal; do not work around it.
- Outside git, `omc checkpoint` reads the shadow snapshots only when `OMC_AUTO_CHECKPOINT=1` is set in the same shell.
