---
name: integration-branch
description: Rebuild one local integration branch from an ordered list of source branches, and detect when its sources or base have moved since the last sync. Use only when the user asks to reconcile or rebuild an integration branch. Requires OMC_INTEGRATION_BRANCH=1.
argument-hint: "configure --base-ref <ref> --integration-branch <name> --source-branch <ref>... | status [--refresh-remotes] | sync [--candidate-ref <commit>] [--refresh-remotes] [--execute]"
disable-model-invocation: true
---

# Integration branch

Keeps one local branch equal to `base + source_1 + ... + source_n`, merged in order with `--no-ff`. The plan and the sync receipt live in `.omc/integration-branch.json` (git-ignored state). The command never pushes, never changes source or base branches, and never opens a pull request.

Enable it for the shell that runs `omc`:

```bash
export OMC_INTEGRATION_BRANCH=1
```

## Commands

1. `omc integration-branch configure --base-ref <ref> --integration-branch <name> --source-branch <ref>...`
   Writes the ordered plan. A plan with other values is refused unless `--replace` is given; replacing it keeps the integration head and `carries_supplied` of the sync receipt and clears its sources, so the next sync rebuilds the branch (a head that holds commits of a supplied candidate still refuses the rebuild). The plan file must be git-ignored; add `.omc/` to `.gitignore` first.
2. `omc integration-branch status [--refresh-remotes]`
   Prints `in_sync`, or `drifted` with `drift_reasons`: `never_synced`, `base_ref_moved`, `source_ref_moved`, `source_set_changed`, `integration_head_changed`, `integration_branch_missing`, `integration_remote_head_moved`. `--refresh-remotes` fetches only the configured remote-tracking refs.
3. `omc integration-branch sync [--candidate-ref <commit>] [--refresh-remotes] [--execute]`
   Without `--execute` it builds the candidate in a temporary worktree and reports `candidate_sha` and `candidate_tree_sha`. With `--execute` it moves the local integration branch only after every merge succeeded, then writes and reads back the receipt. `--candidate-ref` uses a manually resolved commit, accepted only when it contains the base, every exact source head and the integration upstream. Execution also refuses to move the branch off its current head unless the candidate contains that head, so a commit made on the branch after the last sync is never dropped: the preview reports it as `dropped_integration_sha`. Merge that head into a candidate and pass the candidate with `--candidate-ref`. `--candidate-ref` is refused when the branch is already in sync.

## Reading the result

- `status: preview_ready` or `synced`: exit 0.
- `status: merge_failed`: a merge conflicted. `conflicted_files` lists the paths; the integration branch is unchanged. Resolve the conflict in a source branch or in a manual candidate, then rerun.
- `status: invalid_state` (exit 2): the message names the blocker, for example a dirty or foreign checkout of the integration branch, a moved ref during the build, or a plan that needs `--replace`.

## Boundaries

- A branch checked out in a clean worktree is moved with `git read-tree -m -u`, after the branch ref has moved with `update-ref` against the expected old head, and only after Git confirms that worktree is the branch's own top-level checkout. A dirty checkout, a second checkout of the same branch, and a rebase or bisect in progress on the branch stop the sync.
- Candidate worktrees are removed by their own path (`git worktree remove`), never with `git worktree prune`.
- Git hooks run as they do for a normal merge, including `post-checkout` for the candidate worktree.
- Requires Git 2.17 or later (`worktree remove`), and Git 2.29 or later for `--refresh-remotes` (`fetch --no-write-fetch-head`). No version check is made, so an older Git fails with its own error.
- A branch that was pushed keeps the commits of its upstream. A source rewritten after the push (a rebase or a force-push) does not remove its old commits from the integration branch: the upstream stays an ancestor of the candidate so the branch stays in sync. Removing them takes a rewrite of the upstream as well (a force-push), because every candidate must contain the upstream.
- The receipt records whether the integration head holds commits of a supplied candidate (`carries_supplied`). Such a head is never rebuilt over unless the candidate contains it. A receipt written before this field is treated as carrying them.
