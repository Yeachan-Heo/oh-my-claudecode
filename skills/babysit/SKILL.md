---
name: babysit
description: "Watch one repo/PR, fix reported blockers, stop at merge-readiness. Never merges or force-pushes."
aliases: []
metadata:
  credits:
    babysit-workflow: pstack
    watch-pr-policy: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
disable-model-invocation: true
omc-on-demand: true
---

# Babysit

> **Deprecated.** This skill is removed in the next major release; see [docs/MIGRATION.md](../../docs/MIGRATION.md). Load the replacements through `skill-router`: `fix-ci` for red checks, `get-pr-comments` for review threads, `fix-merge-conflicts` for conflicts, and `stacked-delivery` for queued stacks. The observation and verdict code stays in `src/features/watch-pr`.

Move the requested PR or stack toward merge-readiness using complete, identity-pinned observations. A clear verdict is readiness, not permission to merge or evidence that the change was verified.

## Observation boundary

Run once when the user supplies fresh facts, asks for an authorized one-shot capture, or an authorized external event supplies them. In Orca, return control after each observation. Do not start a poller, watcher, sleep loop, daemon, or persistent mode; the only exception is the opt-in `omc pr-watch` described below. Nothing here discovers PRs, retries, merges, or authenticates.

Two explicit one-shot steps exist. Capture reads one observation of the explicit targets from GitHub through the user's existing `gh` login and prints it as JSON. Status classifies a supplied observation and prints the verdict envelope. Both are bounded single invocations that emit one JSON object and exit.

For an installed build, run the feature entries directly after resolving the installed package root as `$root`.

```sh
node "$root/dist/features/watch-pr/capture-cli.js" --repo OWNER/REPO --pr N [--pr N ...] [--mode single|stack|queued-stack] [--timeout SECONDS] > observation.json
node "$root/dist/features/watch-pr/cli.js" --status-only --input observation.json
```

For a source checkout with dependencies installed, use the actual TypeScript entries.

```sh
node --import tsx src/features/watch-pr/capture-cli.ts --repo OWNER/REPO --pr N [--pr N ...] [--mode single|stack|queued-stack] [--timeout SECONDS] > observation.json
node --import tsx src/features/watch-pr/cli.ts --status-only --input observation.json
```

Repeated `--pr` flags define the stack order and every PR must be listed. Omit `--input` or use `--input -` for status stdin. Capture output and status input share a 16 MiB limit; an oversized capture is rejected with a typed ERROR instead of emitting an unreadable observation. There is no shared `omc watch-pr` registration.

Capture uses the existing `gh` login, which belongs to the user. Never index, read, copy, or forward credentials or tokens. If `gh` is unauthenticated or the repository is inaccessible, the command fails with a typed error and a nonzero exit. Report it and stop. Do not retry with another identity, log in, or fall back to unauthenticated discovery.

With `OMC_PR_WATCH=1`, you can hand the polling to the opt-in watch: run `omc pr-watch add <url>` for the PR
(add `--session <id>` for this session). `add` starts the watch daemon when it is not running, so no separate `daemon start` is needed; then wait. The watch reads the PR for you and delivers `[omc pr-watch]`
events (CI failure, merge conflict, new head, state change, new comments) to this session, waking it when idle.
Act on each event with the steps under "Act and report", and stop the watch with `omc pr-watch rm <url>` once the
PR is merged or closed. Without the switch, the one-shot observation rule above applies.

Capture binds every read to the head SHA reported by the initial PR view. All acquisition uses SHA-bound GraphQL pages. It never runs `gh pr checks`, lists PRs, or uses `gh`'s exit code as a verdict. A head that moves between observations is a legitimate new observation. A surface that cannot be fully read is preserved as a typed `unavailable` failure, never downgraded to passing or "not configured".

## Supply complete facts

The validation boundary is `parseWatchObservation` in `src/features/watch-pr/snapshots.ts`. Supply these fields.

- `schemaVersion: 1`, a positive `sequence`, an ISO `observedAt`, and `mode` of `single`, `stack`, or `queued-stack`.
- Nonempty `targets` and `snapshots` in the same order. Every target requires exactly one snapshot. `single` requires one target.
- Each identity has `owner`, `repo`, `number`, `baseRefName`, `headRefName`, and the full `headSha`. The corresponding snapshot identity must match every field. Include every PR in the intended stack. The selector does not discover omitted PRs.
- An open snapshot has `state: "open"`, `identity`, `isDraft`, `mergeable`, `mergeStateStatus`, `reviewDecision`, `reviewRequired`, `checks`, and `threads`. Enum fields use the normalized values in the schema. The parser also normalizes uppercase gate enums and an empty GitHub review decision.
- `reviewRequired` comes from branch protection and applicable rulesets. A missing approval blocks only when required. `review_required` itself also blocks. Never infer that a review is optional from an empty decision.
- Available checks use `{ "kind": "available", "source": "graphql-rollup", "checks": [{ "name": "ci", "state": "pass" }] }`. Capture always produces this source because its only checks read is the SHA-bound GraphQL rollup. A caller that already holds a legacy `gh pr checks` observation may still supply `"source": "gh-pr-checks"` and status classifies it unchanged. Buckets are `pass`, `fail`, `pending`, `skipping`, and `cancel`. Available checks must be nonempty. When every check is `skipping`, the same 60-second head-scoped confirmation below applies. Supply `firstSeen` on the available-check object for status-only evaluation. An empty or unreadable checks read is a query failure, not proof of absent configuration.
- Confirmed absent configuration uses `{ "kind": "configured-none", "evidence": "<configuration inspection evidence>" }`. Readiness requires `firstSeen: { "identity": <same full identity>, "observedAt": "<ISO time>" }` at least 60 seconds earlier. A new head or different repository, PR, base, or branch resets the window. A zero-run anomaly in a repository with PR workflows needs investigation, not this path.
- Threads use `{ "kind": "available", "threads": [{ "id": "T", "resolved": false, "inScope": true }] }`. Supply the complete thread surface even after approval. An unresolved in-scope thread blocks. A failed read uses `{ "kind": "unavailable", "failure": <typed query failure> }` for either threads or checks. Preserve query failure details and command exit codes.
- A closed snapshot has `state: "closed"`, its `identity`, and `mergedAt: null`. A merged snapshot has `state: "merged"`, its `identity`, and the actual ISO `mergedAt`. Closed is not merged.

Do not manufacture missing facts or downgrade unavailable data to green. Invalid or incomplete input exits 1.

## Apply the verdict

`selectWatchStackVerdict` checks blocker tiers across the entire stack. A conflict on a later PR takes priority over a failed check on the first PR. Within each tier, the first supplied PR wins.

1. Conflicts, including `DIRTY` and `CONFLICTING`, block.
2. Unresolved in-scope threads block.
3. Failed or canceled checks block. `UNSTABLE` blocks when no visible check is pending. Unavailable surfaces preserve their query failure.
4. Closed-without-merge, `BLOCKED`, `BEHIND`, requested changes, and required missing approval block.
5. Drafts, unknown mergeability or aggregate state, pending checks, and an unserved no-checks window wait. `HAS_HOOKS` alone does not wait.
6. Otherwise the stack is `clear`. Only a stack whose every PR is actually merged is `allMerged`.

Native guardrails intentionally differ from upstream pstack. A successful head rollup does not override `BLOCKED`. Unknown mergeability waits. An empty check read does not establish configured-none. Drafts retain the existing native wait and have no allow-draft bypass. Capture does not choose a fast path and does not fall back to a headless checks call.

The status envelope includes schema version, sequence, observation time, identities, snapshots, verdict, exit code, `mergeAuthorized: false`, and `queueComplete`. A queued stack with clear but unmerged PRs waits for an externally observed merge. `queueComplete` is true only for `allMerged`.

Exit codes are 0 for clear or allMerged, 1 for invalid input, 2 for conflicts, 3 for threads, 4 for CI blockers, 5 for waiting, 6 for other gates, and 7 for query failure. Preserve a nonzero exit. Do not report it as a successful readiness check.

## Act and report

Verify the exact repository, PR, base, head branch, and SHA before any mutation. Pass that identity to each fix lane. Use one fix lane at a time and wait for its result before accepting another observation.

- CI blocker. Load `fix-ci` through `skill-router` and use it to classify real, flaky, or environmental failures and run the relevant checks.
- Review blocker. Load `get-pr-comments` through `skill-router` and use it on the explicit repository and PR. Triage each in-scope thread, then `execute` makes the fixes. Dismiss non-issues with a concrete reason. Reply in a thread or resolve it only when the PR owner authorizes it. Approval does not resolve threads.
- Conflict. Load `fix-merge-conflicts` through `skill-router` and use it in its no-rebase mode on an owned checkout. Resolve through a merge commit only. Report to the owner if the branch is not yours.
- Waiting. Report the missing gate and return control for the next authorized external observation. Do not self-approve or start a watcher other than the opt-in `omc pr-watch`.
- Clear. Report merge-readiness and stop. The user retains the merge decision.

When a host driver records rounds of this skill with the opt-in fleet (`OMC_FLEET=1`), record a round only after a fix lane actually ran, never for a bare observation, and only for the review-thread and conflict lanes. A CI lane is recorded by `fix-ci`, so no round counts twice. Use `omc fleet record --repo HOST/OWNER/REPO --pr N --round K --verdict progress|blocked|failed`, with K as `fix-ci` defines it. `progress` means a lane pushed, `blocked` means a lane ran and nothing was pushed, `failed` means a lane errored; `blocked` and `failed` both count as failed rounds. `omc:needs-human` and a comment appear after three failed rounds in a row or `OMC_FLEET_MAX_ROUNDS` records (default 8) — stop and report the escalation. A person clears it with `omc fleet rearm`; `omc fleet list` shows the takeovers and `omc fleet sweep` releases takeovers stopped longer than `OMC_FLEET_AUTO_RELEASE_DAYS` (default 3). Without the switch, skip the record. None of this starts a poller: the host still owns observation timing.

Never merge, rebase, force-push, or approve a review through this skill.

Report the verdict, pinned identity, observation time, changes since the last observation, remaining blockers, and exact executed commands. Watch verdicts are not verification ledger entries. When you actually execute a check, use `appendLedgerEntry` and `defaultLedgerPath` from `dist/features/verification-ledger/index.js`. The writer owns header creation, locking, and verdict validation. Record one entry per executed check. Never append raw TSV or record one entry per observation. Resolve the package through plugin-root variables or installed-package resolution and report a resolution failure.

## Optional host-driven runner

`createWatchRun` and `runWatchStep` in `src/features/watch-pr/runner.ts` support a read-only injected reader and clock. Each call reads at most one complete stack. State carries bounded attempts, consecutive-failure backoff advice, a deadline, and head-specific no-checks history. The host owns state storage and the next event. The runner schedules nothing, discards untrusted first-seen history, resets history on new heads or unreadable observations, and terminates a queued stack only after every observed PR is merged.

This is not the full upstream watch runner. A live `gh` reader exists for one explicit capture (`createGhWatchReader`), but PR discovery, automated event delivery, background polling, scheduler, persistent state, and merge action are not provided by this runner; the opt-in `omc pr-watch` is a separate watcher. The host must cancel a hung reader. The deadline is checked before and after a read and does not interrupt an unresolved promise.

<!-- omc-native-guidance:playbooks:start -->
## Bundled playbooks
Catalog: `../map/playbooks/index.json` relative to this skill directory.
- `--playbook babysit`: read `../map/playbooks/babysit.md` (native owner `babysit`).
Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.
Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.
Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.
<!-- omc-native-guidance:playbooks:end -->
