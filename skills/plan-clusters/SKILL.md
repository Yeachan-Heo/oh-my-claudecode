---
name: plan-clusters
description: Cluster an open issue or PR backlog by root cause into a few plan masters. Snapshots the backlog completely, drafts the clusters locally, and writes to the tracker only after the user approves each cluster.
short_description: Cluster an open issue or PR backlog into plan masters; drafts locally, writes after approval
argument-hint: "[cluster | triage #N | bundle plan-XX | --prs | --check-end-state]"
level: 3
disable-model-invocation: true
---

# Plan Clusters

Issues are symptom data. The unit of work is the architectural defect that produces them. This skill groups a backlog into a small set of plan masters, one per defect, so the end state is open issues == open plans.

It does not decide for the captain. Opening masters, posting redirect comments and closing as `not planned` are new decisions (see Boundary). Without approval the result is a local draft.

## When to use

- The repo has 20 or more open issues and many look like duplicates or platform-specific symptoms of one defect.
- The user asks to triage, consolidate, cluster, dedupe or build a plan from the issue list.
- A new bug arrives and the user wants to know whether it belongs to an existing plan.
- A plan slice is ready and an open PR set should be routed or bundled.

## When not to use

- Fewer than about 15 open issues: close or fix them one by one.
- The issues share no root cause: one fix per issue is correct.
- The repo has no plan-master discipline and the user does not want one: propose first, do not impose.

## Requirements

`gh` on PATH, logged in, with read access to the repository. Node 20 or newer. Writes need `gh` with issue write access and only after approval (Boundary).

## Snapshot first

Every mode starts with a complete snapshot of the open backlog. The script reads only; it reads the total from the search API, pages until the list matches that total, and fetches each comment thread.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/plan-clusters" "${OMC_PLUGIN_ROOT:-}/skills/plan-clusters"; do [ -f "$H/scripts/issues-snapshot.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/issues-snapshot.mjs"                 # writes .omc/plan-clusters/<owner>/<repo>/<date>/issues.json
node "$H/scripts/issues-snapshot.mjs" --prs           # the same for open PRs, into prs.json
node "$H/scripts/issues-snapshot.mjs" --check-end-state  # lists open issues without the plan label
```

- Exit 1 with `incomplete: X of Y` means the list is short. Nothing is written. Rerun; do not cluster a partial backlog.
- The search API returns at most 1000 results. A larger backlog fails the same way; split the work by label before clustering.
- The snapshot excludes existing masters (label `plan`). Mode 1 must not read them before clustering.
- Snapshots are namespaced by the resolved repository (`<owner>/<repo>`), so two repositories sharing the same OMC state root on the same date do not overwrite each other's backlog.

## Mode 1: cluster pass (initial reduction)

Use when the backlog has never been consolidated or a fresh re-cluster is wanted.

1. **Start blind.** Read the snapshot in full: body and comments. Do not read prior plan notes, `plan`-labeled masters, or closed-issue redirect trails. Prior clusterings anchor the new one to old surfaces. Compare against existing masters only after the new clusters are named.
2. **Cluster by root cause.** The test: would one architectural change retire all of these? Not: do they share a word? "Windows" is a surface. "Spawn contract violated by host shells" is a root cause.
3. **Name each cluster as a defect.** Title: `[plan-XX] <architectural defect>, <scope>`. The title must imply a fix. Example: `[plan-XX] Child process ownership, every process the worker spawns dies with the worker`.
4. **Draft one master per cluster** in `.omc/plan-clusters/<owner>/<repo>/<date>/proposal.md`: defect, children by number, fix sequence, and a test matrix that stops regression. Use the template in `references/gh-primitives.md`.
5. **Check the health of the result** (see Health checks).
6. **Stop** after the proposal is written. Posting it is Boundary.

Target for about 100 issues: 4 to 8 masters. More than 10 means clustering by surface. Fewer than 3 means clusters too broad to ship as one PR each.

## Mode 2: triage (new incoming bug)

Use when a new issue arrives after consolidation.

1. Read the new issue in full.
2. For each open master ask: would the fix described for this master also fix this bug? If yes, it belongs to that plan.
3. A match: draft a "Round N" comment for the master. It names the child by number, gives the symptom in one line, sketches the fix in 1 to 3 lines, and adds any test-matrix cell the bug exposes. It is posted only under Boundary.
4. No match and the bug is genuinely novel: draft a new master. Most bugs are children of existing plans.

## Mode 3: bundle (ship a cluster)

Use when a plan slice is ready. One PR closes every child of the master.

1. List the master's children from the body and the Round comments.
2. Verify each child's symptom is covered by the architectural fix in the PR. A child not covered means the PR is not ready, or the child belongs to another plan.
3. Draft the PR description: title is the slice; the body lists every child as `Closes #N`, so GitHub closes them on merge.
4. Put the plan's test matrix into CI in the same PR. Without it the cluster re-emerges.
5. After merge, close the master only when every child is covered. Otherwise leave it open and link the PR as a partial checkpoint.

## PR backlog (`--prs`)

Run the same clustering over open PRs when dozens of them carry one symptom family. Read each PR in full: body, comments, reviews, changed files (`gh pr view N --json body,comments,reviews,files`). Check whether the fix already landed on the default branch.

Card each PR with one verdict:

- `BUNDLE-CANDIDATE`: sound fix for the bundle PR; keep the author's credit.
- `STANDALONE`: small and self-contained; can merge ahead of the bundle.
- `NEEDS-REWORK`: right diagnosis, blocked on a named item.
- `OUT-OF-SCOPE`: a capability, not a defect; route to the roadmap master.
- `SUPERSEDED`: already on the default branch or obsoleted by another PR.
- `JUNK`.

A PR cluster with no master is a new plan. Open the master in the proposal before routing.

## Health checks

- **Graveyard master:** five or more Round comments and no shipping PR. Force a PR or split the plan.
- **Over-broad master:** the children cannot fit one PR. Split it.
- **Surface cluster:** children share a topic but not a fix. Re-cluster by root cause.
- **Stale body:** the body no longer matches the Round comments. Fold the rounds into the body.
- **Too many masters:** more than 10 for about 100 issues. Re-cluster.

## Boundary: what this skill may write

- **Default output is local.** The draft is `.omc/plan-clusters/<owner>/<repo>/<date>/proposal.md`: each proposed master, its children, verdicts, and evidence from the snapshot. Nothing is sent to the tracker.
- **Remote writes need two things:** the user approves each cluster in this session, and the user confirms this session is the only writer to the repository. Only then run `gh issue create`, `gh issue comment` or `gh issue close`, one cluster at a time.
- Creating masters, redirect comments and `not planned` closures are new decisions reserved for the captain, as in the `harbor` skill. The tracker is the only record: no local store of decisions.
- Post comments serially with a pause of about 3 seconds. Parallel `gh` writes hit the abuse limit. Log OK or FAIL per number and retry failures serially.
- Never close a child before its master exists. A child needs a redirect target.
- Never close a child that is a feature request or has no shared root cause. It stays open.
- Tracker text is English. Quote a reporter's words verbatim only where evidence needs it.

## Stop conditions

- Cluster pass: the proposal is written, every open issue is assigned to one cluster or listed as unclustered, and the health checks pass.
- Triage: the child has a drafted Round comment on a master, or a drafted new master, awaiting approval.
- Bundle: the PR is drafted with `Closes #N` for every covered child.
- Cluster pass after approval: `--check-end-state` returns 0, meaning every open issue carries the plan label.

## Failure modes

- Clustering before reading every body and comment.
- Reading old plans or masters before the new clusters are named.
- Closing children before the master is open.
- Redirecting an issue that is not a symptom.
- Closing a master before every listed child ships.

## References

- `references/gh-primitives.md`: the `gh` calls behind each step, the master body template, and the comment pacing rule.
