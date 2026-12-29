---
name: merge-gate
description: Decide whether an open pull request may be merged on the exact head that was reviewed and verified, record that decision as a review, and merge only when the owner runs it with OMC_PR_MERGE=1 and --execute. Holds the merge on any failed rule; never merges on its own.
argument-hint: "<nr PR> [--execute] [--admin --owner-requested] [--maintainer-authorized] [--checks]"
level: 3
disable-model-invocation: true
---

# Merge gate

This skill is for a maintainer who has decided to merge a pull request. The
script `scripts/merge-gate.mjs` checks the rules below and reports the reasons
for a hold. It merges only when every rule holds, the owner set `OMC_PR_MERGE=1`,
and `--execute` is given.

## Order of work

1. Check out the pull request head locally. `git rev-parse HEAD` must equal
   the `headRefOid` of the pull request, or the gate reports `head_mismatch`.
2. Run the decision without `--execute`:
   `node ${CLAUDE_SKILL_DIR}/scripts/merge-gate.mjs <nr> [--checks]`.
   It prints `decision` and `reasons` as JSON. Exit 0 means `merge_ok`.
3. Fix each reason, then run step 2 again:

| Reason | Meaning | What to do |
| --- | --- | --- |
| `head_mismatch` | local HEAD differs from the remote head | push or fetch so both are the same commit |
| `not_open` | the pull request is closed or merged | nothing to merge |
| `not_mergeable` | GitHub reports conflicts (`mergeable` is not `MERGEABLE`) | resolve them; see the owner override below |
| `changes_requested` | the review decision is 'changes requested', or the newest approval, change request or dismissal of a writer on this head is a change request | address them; a later approval from that writer replaces the request |
| `no_review_on_head` | no review of this head by someone else with write, maintain or admin permission on the repository (an approval or a comment; a dismissed review, the author's own review, a decision review and a review by someone with read permission do not count); a 404 from the permission lookup counts as no permission | get a review on this head |
| `permission_unknown` | the permission lookup of a writer's review on this head failed for any reason other than a 404 (network, rate limit, unreadable answer), so that review may be the one that decides `changes_requested` or `base_moved` | rerun the gate when the lookup answers |
| `base_moved` | the base branch moved after the gate's last decision on this head | rebase or re-check, then record a new decision |
| `no_verification` | the ledger has no row for this head with a passing verdict, or the newest row failed; a row counts when its ref is the pull request number, the head branch name or the repository id (`git-common-dir:<path>`, as stacked-delivery writes it) | run verification and append its row |
| `unresolved_threads` | a review thread is open, or there are more than 100 threads | resolve them |
| `protected_surface` | a changed path (or a rename's previous path) is in the protected list, or the pull request changes `.omc/merge-gate.json` | a maintainer decides; see below |
| `files_truncated` | the pull request has 3000 changed files or more, so the list may be cut | split the pull request |
| `reviews_truncated` | the pull request has 3000 reviews or more, so the list may be cut | a maintainer decides |
| `delivery_check_<verdict>` | `omc delivery check --stage merge` did not accept | fix what the check reports; the check runs only when `OMC_DELIVERY_CHECK_COMMAND` is set, and without it the gate skips it with no reason in the output |
| `ci_failed`, `ci_pending`, `ci_unknown`, `ci_none` | only with `requireChecks: true`: a check failed, is pending, has no verdict, or the head has no checks | fix the check, or wait for it to finish; a check that never runs needs its workflow fixed |

## Status checks

`--checks` adds the checks of the head to the output as `checks`: `state`
(`failed`, `pending`, `unknown`, `passed` or `none`) and the names of the failed,
pending and unknown checks. It does not change the decision. `requireChecks: true`
in `.omc/merge-gate.json` also holds the merge unless the state is `passed`. Without
either, the gate reads no checks and the output has no `checks` key.

## Recording the decision

Write the decision as a review on the exact head. The body file must contain
the marker and the base the decision was made on:

```
omc-merge-gate decision for head <head sha>
base: <baseRefOid>
verdict: merge | hold
reasons: <comma separated reason codes, or none>
```

Then run `gh pr review <nr> --comment --body-file <file>`. GitHub attaches the
review to the head that is current when it is posted. A decision review is a
marked review by someone with write access. The gate does not count it as a
reviewer review, so a decision alone does not satisfy `no_review_on_head`.

`base_moved` compares the base with the base written in the newest decision
review on the head. With no decision review on the head the gate has nothing to
compare, so it does not check the base. Record a decision after every base change.

After a rebase or any change to the head, the decision no longer applies: start
again from step 1.

## Merging

- `--execute` runs `gh pr merge <nr> --match-head-commit <head sha> --<method>`.
  The method comes from `mergeMethod` in `.omc/merge-gate.json` (`squash` by
  default). Without `OMC_PR_MERGE=1` the script refuses with exit 3 and merges
  nothing.
- After a successful merge the script prints the commands that synchronize the
  base branch of the pull request. It does not run them; run them yourself.

## Protected surface

`.omc/merge-gate.json` is read from the repository root, whatever directory the gate runs in. Its `protectedPaths` are glob patterns (`**` for any depth,
`*` for one segment). Without that file, the authority-surface list of the plugin's
`pr-safety-precheck.mjs` applies. A change to such a path is held until
the maintainer passes `--maintainer-authorized` for this merge. A rename counts
both its old and its new path. `.omc/merge-gate.json` itself is always protected,
whatever the list says: the gate reads it from the head, so a pull request that
changes it is held the same way.

## Owner override

`--admin` makes the merge with GitHub's administrator rights. It needs
`--owner-requested` in the same command. The gate skips only its own
`not_mergeable` reason. The flag itself is passed to `gh pr merge`, which
bypasses branch protection (required checks and required reviews as well as
conflicts); the gate reads no required reviews. It reads checks only with `--checks` or
`requireChecks`, and `--admin` never removes a `ci_` reason. It never bypasses
the review on the head, the verification row, or the review threads. Without
`--owner-requested` the script refuses before it reads anything.

## Never

- Merge a head that differs from the one that was reviewed and verified.
- Merge with an open review thread. The gate has no override for threads.
- Add `--admin` without the owner's request in this session.
- Run the base-branch sync commands from the script output for the owner.
