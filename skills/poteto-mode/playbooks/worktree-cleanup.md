### Worktree and simulator cleanup

1. Snapshot and audit. Record `df -h /`, then collect the state of every
   worktree from git, never from hand-typed paths:

   ```bash
   git worktree list --porcelain
   du -sh <path>            # per worktree
   git -C <path> status --porcelain
   git -C <path> log -1 --format='%ci %s'
   gh pr list --head <branch> --state all
   ```

   Classify each worktree by size, age, merge state, uncommitted work, PR
   state, and the newest session that touched it. The `project-session-manager`
   skill knows OMC's worktree layout and can list live sessions; prefer its
   view over a guessed path. Background the byte-size scan when the set is
   large (**Build the Lever** in `principles`).
2. The classification is advice, not permission. The pinned and active
   sessions are the real artifact (**Prove It Works**). Get that set from the
   user or the session list and cross-check every candidate. A classification
   can mark a worktree safe that the user had pinned, so the pinned set wins.
3. Verify usage before deleting. For every recent-session row, or anything
   you doubt, fan subagents out to read the transcripts and report whether the
   session is pinned or ongoing and which worktrees it touches (**Guard the
   Context Window**; transcripts are bulk). A pinned session can spawn arena
   and repro trees into sibling worktrees via background subagents, and those
   are in use even when their names never hit the sidebar. Pick each
   subagent's model tier for the job, per the Subagents section.
4. Pause on irreversible loss. `wip:N` is N tracked uncommitted edits. Show
   the diff and get a decision first, since removing a clean worktree is
   recoverable from its branch but uncommitted work is gone. `scratch:N` is
   untracked throwaway, safe to drop, but name the files. Per Autonomy, clean
   and merged and not-in-use proceeds. `wip` and in-use pause.
5. Prune the confirmed set. Per path, `git worktree remove --force <path>`.
   If the dir survives on ignored build artifacts, `rm -rf` it, then
   `git worktree prune`. Branch refs survive, so no commits are lost. Confirm
   with `df -h /` and re-list.
6. Simulators and other reclaimers. Simulators are usually the next-biggest
   win. These deletes destroy data, so get the operator's explicit go first,
   naming the exact set. Then: `xcrun simctl --set testing delete all`
   (XCTestDevices clones), `xcrun simctl delete unavailable`, and
   `xcrun simctl runtime list` then `runtime delete <id>` for old runtimes.
   More when needed: Xcode `DerivedData` and `iOS DeviceSupport`, editor
   state backups, and package caches (pnpm, uv, brew, yarn). Clear only
   caches the user has not said to keep.

This is the one playbook that deletes user state with no code review to catch
a slip, so the gates above are the review.

**Reply:** `df -h /` before and after with space reclaimed, the worktrees
pruned, and a one-line reason for each held back (in-use by which session, or
uncommitted work).
