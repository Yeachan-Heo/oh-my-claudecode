# GitHub CLI primitives for plan-clusters

Read calls are safe to run at any time. Write calls run only under the Boundary section of SKILL.md: one approved cluster at a time, serially.

## Resolve the repository

```bash
gh repo view --json nameWithOwner --jq .nameWithOwner
```

The snapshot script runs this itself when `--repo OWNER/NAME` is not given.

## Read: the snapshot

The snapshot script issues these calls. They are listed here so a reviewer can reproduce them by hand.

```bash
# Total of open issues without the plan label (issues only; open_issues_count also counts PRs and is not used)
gh api "search/issues?q=repo:OWNER/NAME+is:issue+is:open+-label:plan&per_page=100&page=1"

# Each further page: same query, page=2, page=3 ... until the collected count equals total_count
# Comments per item: a list call does not return comment bodies
gh issue view NUMBER -R OWNER/NAME --json comments
gh pr view NUMBER -R OWNER/NAME --json comments
```

The search API returns at most 1000 results. Above that, the snapshot refuses.

## Read: PR evidence

```bash
gh pr view NUMBER -R OWNER/NAME --json body,comments,reviews,files,statusCheckRollup
```

## Read: the end state

```bash
gh issue list -R OWNER/NAME --state open --json number,title,labels --limit 1000
```

`--check-end-state` does the same filter itself, through the search API, and exits 1 when any open issue lacks the plan label.

## Write: create a plan master (after approval only)

Write the body to a local file first, then create:

```bash
gh issue create -R OWNER/NAME --title "[plan-XX] DEFECT, SCOPE" --body-file .omc/plan-clusters/OWNER/NAME/DATE/master-plan-XX.md --label plan
```

Check the new issue exists before any child refers to it.

## Write: redirect a child (after approval only)

```bash
gh issue comment CHILD -R OWNER/NAME --body "Consolidating into #MASTER (plan-XX). The root cause and fix sequencing are tracked there alongside the rest of the cluster; please follow that issue for progress."
gh issue close CHILD -R OWNER/NAME --reason "not planned"
```

Pause about 3 seconds between writes. Log OK or FAIL per number. Retry failures one at a time.

## Write: a Round comment on a master (after approval only)

```bash
gh issue comment MASTER -R OWNER/NAME --body "$(cat <<'EOF'
**Round N consolidation**

- #CHILD (one-line symptom) folded into this plan as <classification>.

Proposed fix: 1 to 3 line sketch.

Adds matrix cell: host / IDE / shell combination.
EOF
)"
```

## Master body template

Draft it locally and pass it as `--body-file`. After creation the issue body is the canonical copy; edit the issue, not the draft.

```markdown
# [plan-XX] DEFECT, SCOPE

## Defect

One paragraph: what is structurally broken and why it produces the observed symptoms.

## Children

- #N: symptom one-liner

## Fix sequence

1. First bounded, reviewable architectural change.
2. Second.

## Test matrix

| Axis A | Axis B | Required behavior |
|---|---|---|

The matrix lives in CI. A regression must fail CI before a user can file it.

## Out of scope

What this plan does not cover, with pointers to other masters.
```

## Final state check

```bash
gh issue list -R OWNER/NAME --state open --json number,title --limit 1000 --jq '.[] | "\(.number)\t\(.title)"'
```

The output should list exactly the plan masters.
