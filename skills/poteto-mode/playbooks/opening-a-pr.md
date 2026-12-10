### Opening a PR

Invoked at the end of every other playbook.

Work from a git worktree off trunk, and keep unrelated work out of it. Rebase
into small, landable commits. Run `ai-slop-cleaner` over the diff before
commit. Confirm the push and PR with the operator unless the current task
already granted it.

Title: `type(scope): subject`, naming a real symbol when one carries the
change. Body: a one-minute briefing under 40 lines with these `##` headings in
order, dropping empty ones: `## Why`, `## What changed`, `## Scope`,
`## Tradeoffs` (only rejected alternatives a reviewer would otherwise ask
about), `## Blast Radius`, `## Verification`.

Stack follow-ups by base branch. Open PRs ready, with `gh pr create` and no
`--draft`. Opening a PR does not start a babysit.
