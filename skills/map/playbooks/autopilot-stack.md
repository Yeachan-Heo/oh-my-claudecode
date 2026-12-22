# Autopilot stack

Native owner: [stacked-delivery](../../stacked-delivery/SKILL.md). Selection returns a no-merge delivery recipe. It does not activate Autopilot, Team, persistent monitoring, or external writes.

## Procedure

1. Apply the scope, operator gates, one-owner discipline, independent live verification, audit trail, stop propagation, and availability rules in [autopilot full](autopilot-full.md). The native owner here remains stacked delivery. An Autopilot or Team controller is used only after explicit authorization and never alongside a competing controller.
2. Stack a PR only when it actually depends on another PR. Independent changes branch from trunk. For a real dependency, use the parent's branch as base and record parent, child, owned files, and checks for each layer. Use [opening a PR](opening-a-pr.md) only if publication is authorized.
3. Verify each layer against its actual parent, and the root against trunk. Use separate [review](../../review/SKILL.md) and [verify](../../verify/SKILL.md) lanes with named head, base, patch, and live evidence. A red middle layer blocks its dependents.
4. A lower-layer update invalidates affected upper-layer evidence. A patch ID can identify an unchanged patch but does not establish an unchanged merge result. Native policy requires rechecking affected layers after a base move. Owners may propose a restack, but this recipe does not rebase, retarget, or force-push. Those writes require their own authorization.
5. Stop when every layer is independently verified and current CI is green, or when a documented blocker or operator gate remains. Return the chain and its evidence to the operator. Do not merge even if another generic workflow would ordinarily proceed.
6. After handoff, nobody pushes or changes a layer without the operator's new go. If monitoring was separately authorized, every audit must retain this no-merge and no-post-handoff-write rule. No watcher or loop starts from selection.

## Native policy and availability

The source permits a restacked patch to retain a verdict by patch ID. This adaptation follows the stricter native base-freshness rule and records fresh affected-lane proof. Cloud execution and cross-vendor review remain conditional host capabilities, not prerequisites supplied by this recipe. Preserve draft-versus-ready status under the explicit publication policy. Never bypass required forge approval or treat status as verification.

Return PRs with parent links, heads, bases, patch IDs, each verifier's verdict, current checks, held layers, and handoff boundary. The result is verified code for operator review, never a claim that the stack merged.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/autopilot-stack.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
