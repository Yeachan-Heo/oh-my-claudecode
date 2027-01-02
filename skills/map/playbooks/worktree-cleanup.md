# Worktree and simulator cleanup

Native owner: [project-session-manager](../../project-session-manager/SKILL.md). Selection returns an audit and approval procedure. It never deletes a worktree, cache, simulator, branch, or user state.

## Procedure

1. Snapshot free disk space with an available host command and enumerate actual worktree paths through Git or the native worktree manager. Do not invent paths. Resolve the intended merge base explicitly, especially when PRs target a branch other than trunk. Then run `omc worktree report --json --base <ref>` once with that base; every later step uses its output.
2. Audit each candidate in that report's output: its size, age, merged state, tracked and untracked edits, PR state, active processes, and associated session. The report gives each copy's size, last-use time, merged state, edits, and running processes; when its `processCheck` is `unavailable`, running processes are unknown. It does not check PR state or the associated session: use the native manager's listing and status capabilities for those. If a classification cannot be reproduced with available read-only tools, leave it unknown.
3. Cross-check candidates against the operator's active and pinned sessions, plus worker and experiment checkouts those sessions own. A suggested safe bucket is advice, not deletion permission. A pinned or in-use checkout is held regardless of age or merge status.
4. For uncertain recent activity, inspect only the relevant current project's authorized session artifacts. Use bounded read-only reductions for bulk. Do not scan unrelated private chats or assume a missing sidebar entry means a worktree is unused.
5. Report tracked work, untracked files, ignored build artifacts, and any ambiguous ownership before proposing removal. Show the owned diff when needed without exposing secrets. Never classify untracked files as disposable merely because they look like scratch output.
6. Require explicit operator authorization for the exact removal set, including any data loss. With that grant, recheck status and use the native manager's targeted cleanup or Git's normal worktree removal. Never use a blanket force removal, recursive deletion fallback, or branch deletion to defeat a failed safety check. If ignored files remain, name them and seek a separate decision.
7. On supported macOS hosts, simulator and development-cache reclamation is a separate proposal. Distinguish test clones, unavailable simulators, runtimes, derived build data, device support, application snapshots, and package caches. Name the paths or identifiers, confirm that they are unused and not retained, and obtain deletion authorization. Other platforms report these controls as unsupported.
8. After authorized removal, re-list worktrees and measure free space again. Use [verify](../../verify/SKILL.md) for the observed before-and-after state. Report retained branches and every held candidate with its reason.

## Native policy and availability

The source's automatic clean-worktree deletion, forced cleanup, simulator wipes, and cache removal are intentionally not activated. Those delete user state, so explicit native approval replaces automatic bucket-based deletion. Missing pinned-session visibility, audit tooling, or disk commands is disclosed and blocks the affected removal, not the read-only audit.

Return disk-space measurements and reclaimed space, paths actually removed under authorization, and one reason for each held candidate. Selecting this recipe proves no cleanup occurred.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/worktree-cleanup.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
