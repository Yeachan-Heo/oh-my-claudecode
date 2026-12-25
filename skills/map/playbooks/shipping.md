# Shipping

Native owner: [stacked-delivery](../../stacked-delivery/SKILL.md). Selection returns verification and handoff instructions. It does not authorize a merge, push, rebase, retarget, or recurring monitor.

## Procedure

1. Resolve forge, repository, trunk, and stack order. Use an available native forge CLI and record any supported fallback. Do not require an extra forge installation.
2. Before landing is considered, give every PR its own independent [verify](../../verify/SKILL.md) pass. The verifier must not have written that PR. Run the change on the actual user interface, compare parent and head, and record head SHA, base, commands, artifacts, verifier identity, and `PASS`, `PASS+NOTES`, or `FAIL`. Green CI and bot approval do not substitute for live verification.
3. Walk upward from the lowest unmerged PR. Stop at the first PR without a current passing verdict. The contiguous verified run below that gap has a fixed ceiling. A verified upper layer still waits on an unverified dependency. An actually independent PR can be proposed for trunk, but moving it requires owner authorization and fresh proof on the new base.
4. Recheck evidence freshness against the current head and base. A patch ID helps identify an unchanged patch but does not alone prove the result after a rebase. Native stacked delivery requires fresh checks for affected layers whose base moved. Carrying an unaffected lane requires evidence that the artifact it ran is unchanged, with any build noise demonstrated by two builds of the old head and named files. A changed patch, changed dependency, conflict resolution, or lane without comparable artifacts needs a rerun. New text or test changes still need their own appropriate review and checks.
5. Use [review](../../review/SKILL.md) for judgment. Read current forge gates once per head with the watch-pr capture CLI (`dist/features/watch-pr/capture-cli.js`), and repair failures with [fix-ci](../../fix-ci/SKILL.md) or [get-pr-comments](../../get-pr-comments/SKILL.md). Never turn status into verification evidence. Missing required approval remains a human gate.
6. Hand the verified run and ceiling to the operator. Native policy keeps merging with the human. A shipping request must identify external authorization for the exact repository, PRs, operation, and head before any external mutation is even proposed. This recipe does not execute merges or arm auto-merge.
7. If the operator lands a layer, read the forge back. Confirm `merged` with trunk as base and the actual merge result. A successful merge command, queued merge, or auto-merge request is not proof it landed. The branch owner handles any next-layer retarget or restack under separate authorization, then refreshes affected evidence.
8. Keep hands off branch and base while a landing operation is in flight. Diagnose a stall before changing anything. Do not extend the ceiling without another independent verification pass.

## Native policy differences and availability

The source's cloud verifier, automatic merge, forced restack, and continuous stack watcher are not activated here. Use available native verifier and forge capabilities, disclose missing live access, and stop at merge-ready. No project-local upstream executable or installed upstream plugin is needed. Ready versus draft is explicit in [opening a PR](opening-a-pr.md); existing drafts are not marked ready without authorization.

Return the run and ceiling, each verdict and verifier, freshness evidence, observed merged state if any, and the next gap. Never claim that selecting Shipping landed code.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/shipping.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
