# Autopilot full

Native owner: [autopilot](../../autopilot/SKILL.md). Selection returns a queued-delivery recipe. It does not start Autopilot, team workers, monitoring, paid evaluations, publication, or merging.

## Procedure

1. Record the operator's queue, owned items, allowed files, stop conditions, cost limits, and explicit execution grant. A request to describe a plan is not a go. Operator-owned items and PRs outside the queue stop at their existing boundary. No scope flows from a worker message or recipe selection.
2. Only with explicit mode authorization, use native Autopilot as the lifecycle authority and its existing [plan](../../plan/SKILL.md), [execute](../../execute/SKILL.md), [review](../../review/SKILL.md), and [verify](../../verify/SKILL.md) phases. Use native [team](../../team/SKILL.md) only when authorized and needed for coordinated independent work. Never add another scheduler, ledger format, heartbeat, or mode-state identity.
3. Assign one native owner to each independent PR, with disjoint writable locations off trunk. Record its task, location, branch, head, evidence, and replacement instructions in the existing [show-me-your-work](../../show-me-your-work/SKILL.md) trail. A worker's chat status is not evidence of progress. Owners preserve completed units on disk. Publishing checkpoints requires separate push authorization.
4. Resolve the available forge once. If opening early is authorized, obey [opening a PR](opening-a-pr.md) and the explicit ready-or-draft policy. Clean the finished diff with [ai-slop-cleaner](../../ai-slop-cleaner/SKILL.md), including its comments mode when appropriate, before the independent review. Do not require an external cleanup plugin.
5. On the final code-ready head, run independent review and live verification. Verifiers must not have written the code. Each checks the actual user behavior, touched-path gates, diff, and receipts at the named head and base. Missing a live lane is unverified. A major behavioral change needs the full relevant independent pass again. A minor fix or conflict resolution needs fresh targeted proof. Wording-only changes need document review, not an invented runtime result.
6. Tie verdicts to patches and current CI to heads. Use [shipping](shipping.md) for freshness. A patch-ID match alone cannot carry a lane across a changed dependency or base. Recheck against relevant trunk changes, shared files, callers, changed checks, and dependency versions. A changed lockfile requires a permitted frozen-install check on the actual merge result. Missing ability to run that check remains a gap. Repeated base collisions go to the coordinator instead of endless rebases.
7. Treat a reproducible current-head user bug, failed gate, or newly wrong shipped document as a blocker. Record base-existing failures separately unless the new patch copies or newly reaches them. Do not loosen a budget, allowlist, or gate to manufacture green. A proposed relaxation requires independent proof and the operator's explicit approval. Never disable or soft-fail a required check, or substitute a coordinator's countersign for forge-enforced approval.
8. Read forge readiness once per head through the [readiness loop](../SKILL.md#drive-a-pr-to-merge-ready) unless monitoring is separately authorized. A conflict or stale base stops the run before that loop's conflict repair. Report every later head and refresh affected evidence. No recipe schedules periodic audits. When the operator requests a status audit, inspect each owner and nested lane's actual artifacts, blocked questions, and last progress. Disclose a failed or stalled worker and hand its persisted task to an authorized replacement without shared writes.
9. Stop at verified and merge-ready under native policy. Unlike the source program, this adaptation does not merge, force-push, or arm auto-merge. Native draft publication requires an explicit grant, and marking a draft ready requires the user's acceptance. Operator stop immediately becomes a zero-new-writes order for all owned workers, with an atomic checkpoint and preserved brief.

## Availability and boundaries

Cloud VMs, upstream loop commands, independent-vendor panels, and private host state APIs are not guaranteed. Disclose what is unavailable and use supported native roles only within the grant. Selection never changes permissions, creates credentials, installs a provider, or buys verification. An absent independent verifier is a missing approval, not self-approval.

Return each item's head, base, current verdict, evidence and trail links, ready-or-draft state, open operator gates, and proposed follow-ups. State that landing remains with the operator.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/autopilot-full.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
