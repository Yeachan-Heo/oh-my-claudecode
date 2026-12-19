# Session pickup

Native owner: [recall](../../recall/SKILL.md). Selection returns recovery instructions. It does not resume a mode, restart workers, or grant the prior run's permissions.

## Procedure

1. Locate the current project's durable state and trail using native recall's trust order. Inspect state, notepad, verification records, decision trail, and the relevant transcript tail. Read metadata and final messages first, then the decisions needed to resume. A pushed branch or supplied remote-session reference is evidence only if access is available and authorized.
2. Keep transcript access inside the active workspace. Do not search unrelated project sessions. For a long trail, use a bounded native read-only reduction and retain source locations. Preserve human rulings in their original wording.
3. Reconstruct checkout, branch, head, worktree, base, landed changes, pending tasks, owner assignments, and earlier decisions from artifacts. Recheck current directory and Git status before any authorized edit. Missing state is reported as missing, not recreated from memory.
4. Compare completed work with the original plan and name the precise resume point. Do not redo an already captured investigation or reproduction merely to replace the previous owner's evidence. Distinguish inherited evidence from new checks.
5. Verify that inherited claims apply to the current artifact and original goal through [verify](../../verify/SKILL.md). A prior self-report alone is insufficient. A stale head, changed base, missing receipt, or uncovered requirement needs a targeted fresh check, not a blanket restart.
6. Route the remaining task to the matching native owner through [map](../../map/SKILL.md). Continue only if the user requested continuation and current authority covers the work. Otherwise report status or a recommendation and stop. Pickup itself ends at this routing boundary.

## Availability and boundaries

The source's cloud-agent dashboard and IDE transcript locations are not assumed to exist. Use available native artifacts and host-provided transcript paths. Disclose unavailable history. No network request, credential change, install, watcher, persistent-mode activation, or external publication follows from selection.

Return where the previous run stopped, what was inherited, any targeted check redone and why, the resume point, and the resulting next action or outcome.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/session-pickup.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
