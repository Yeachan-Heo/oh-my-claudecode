# Opening a PR

Native owner: [pr](../../pr/SKILL.md). Selection returns preparation and publication instructions. It does not commit, push, open a PR, start babysitting, or authorize any external action.

## Procedure

1. Confirm the user authorized publication to the exact repository and branch. Work from the task's isolated native worktree and keep unrelated edits out. Do not create another worktree when the task already has one. Verify branch, head, base, and owned files before preparing writes.
2. Keep changes small and dependency ordered. Stack a follow-up only when it needs the parent's code, with the parent branch as base. Otherwise branch from trunk. A rebase or forced update is a separate owner operation and never implied by PR preparation.
3. Apply [ai-slop-cleaner](../../ai-slop-cleaner/SKILL.md) to the branch's own diff before an authorized commit. Its comments mode replaces the source's external comment-cleanup dependency. Keep cleanup and [review](../../review/SKILL.md) separate. Stage explicit owned paths, never unrelated build residue or secrets.
4. Assemble the body through the native PR owner from existing [verify](../../verify/SKILL.md) evidence. Do not invent checks or recollect them merely to improve the story. State the goal, behavior change, scope, rejected alternatives only when useful, blast radius, rollback, and exact evidence links. Use [technical-writing](../../technical-writing/SKILL.md) with its unslop mode.
5. Use `type(scope): subject` as the title, naming the relevant symbol when useful. Keep the body under 40 lines. Preserve native PR sections and any repository-required template. The source's optional `Why`, `What changed`, `Scope`, `Tradeoffs`, `Blast Radius`, and `Verification` outline is a compatible content checklist, not authority to override the native owner's body contract. Follow repository attribution rules.
6. Resolve the available forge CLI. Use GitHub CLI when supported; use another already configured forge only with explicit repository access. Do not install a CLI, configure credentials, or require an extra review product.
7. Decide ready versus draft from the user's actual publication grant. For an explicitly authorized ready PR, omit a draft option and state ready-for-review. If the native Autopilot closeout authorizes a draft only, keep it draft and wait for the user's acceptance before marking it ready. If the grant does not settle the mode, return the body without creating a PR. Do not infer ready status from the source's unconditional ready rule.
8. Read the forge back after any authorized creation. Confirm URL, repository, head, base, title, and draft state. Opening a PR does not start [babysit](babysit.md) or grant merging authority.

## Native policy and availability

Ready versus draft is an explicit native authorization decision, not a silently inherited upstream default. A missing forge, credentials, publication grant, required reviewer, or evidence means preparation can finish but publication cannot be claimed. No auto-merge, watcher, permission change, paid API, or persistent mode starts here.

Return the body and its evidence pointers, or the actual PR URL and confirmed state when creation was authorized and observed. Name any outstanding publication or review gate.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/opening-a-pr.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
