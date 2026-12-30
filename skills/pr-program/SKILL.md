---
name: pr-program
description: Inventory of pull requests across several repositories with a stored baseline; reports material changes only (state, head SHA, checks, review, priority). Read-only on GitHub. Manual; monitor with /loop.
argument-hint: "[reconcile] [--id <program>] [--every <interval>]"
disable-model-invocation: true
---

# PR Program

Follows one program of pull requests spread over several repositories. Each run takes a fresh snapshot with `gh pr list`, compares it with the stored baseline, and reports only changes that matter. This skill only reads GitHub: it never reviews, approves, merges, comments, or pushes.

## Arguments

- `reconcile` (default): one run.
- `--id <program>`: state key; lowercase letters, digits, dashes. Required. Ask the user if it is missing.
- `--every <interval>`: `30s`, `30m`, `2h` or `1d`. Records the next due time and prints a loop command (see Monitoring). It does not start a loop.
- Scope, required on every run and kept identical between runs: `--repos owner/name[,owner/name]`, `--author <login>`, `--states open[,merged,closed]` (default `open`), `--since <ISO date>` (a fixed date, not a sliding window), `--limit <n>` (default 200).
- `--priorities <file>`: optional JSON object mapping `owner/name#number` to `P0`, `P1` or `P2`.

## Rules

- Priority comes from the product requirement a change serves, never from CI color. Write the mapping into the priorities file from the requirement text. A change you cannot tie to a requirement stays `unclassified`.
- Before recommending a CI fix, check whether the same failure already happens on the base branch. A failure present on the base is not the change's failure.
- Keep the scope identical between runs. A different scope changes the fingerprint: the baseline stays put and the run reports `scopeChanged`. Stop and ask the user before using `--reset-baseline`.
- Hand off instead of doing it here: a deep code review goes to `review`; load `fix-ci` through `skill-router` for a red check; load `get-pr-comments` through `skill-router` for a review thread (triage, then `execute`); load `fix-merge-conflicts` through `skill-router` for a conflict (merge commit only; no rebase, no force-push); load `stacked-delivery` through `skill-router` for a queue that lands as a stack. Approval, merging, rebase, and force-push are maintainer decisions and are not part of this skill.
- Do not edit any repository and do not comment on pull requests.

## Steps

1. Locate the skill files. Run this command; its output is the absolute skill directory, `<skill>`, used in every command of this skill. If it prints nothing, report that the skill files were not found and stop.

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/pr-program" "${OMC_PLUGIN_ROOT:-}/skills/pr-program"; do [ -f "$H/scripts/monitor-state.mjs" ] && break; H=; done; echo "$H"
   ```

   Check that the project `.gitignore` contains `.omc/`. Without it the monitor refuses to write (`not_ignored`) when the state directory is inside a git repository; add the line first. A state directory outside every repository (`OMC_STATE_DIR`, a workspace without a repository, `~/.omc`) is not checked.
2. Ask for the state directory from the project root, then take the snapshot into it:

   ```
   node "<skill>/scripts/monitor-state.mjs" --id <id> --print-state-dir
   mkdir -p <state>
   node "<skill>/scripts/collect-snapshot.mjs" --repos <list> [--author <login>] [--states <list>] [--since <ISO date>] [--limit <n>] [--priorities <file>] > <state>/current.json
   ```

   `<state>` is the path printed by the first command.

   If the command fails (gh missing, not logged in, repository not visible), report the error text and stop. Do not guess rows.
3. Record the run and compare with the baseline:

   ```
   node "<skill>/scripts/monitor-state.mjs" --id <id> --current <state>/current.json [--every <interval>] [--reset-baseline]
   ```

   A quiet run prints nothing; then say nothing to the user. Otherwise it prints a JSON delta:
   - `added`, `removed`: rows that appeared or disappeared. `removed` is trusted only when `baselineAdvance` is true.
   - `changed`: each row with the fields that moved, with before and after values.
   - `scopeChanged: true`: the scope differs from the stored baseline. Report it and ask the user what to do.
   - `baselineAdvance: false`: the snapshot was incomplete, because a repository's listing for one state returned as many rows as `--limit`. Raise `--limit`, or narrow `--states`, and run again. `--since` does not help: it filters after the count.
4. Report the delta in the user's language: one line per change with why it matters, for example `octo/app#7: head moved, checks now failed`. Do not report unchanged rows.

The first run for an id has no baseline: every row appears as added and the baseline is stored.

## Monitoring

With `--every <interval>`, after a successful run print exactly one line for the user to start monitoring with `/loop`, carrying this run's values and scope flags:

`/loop <interval> Read <skill>/SKILL.md and run: reconcile --id <id> <scope flags>`

`<skill>` is the absolute path from Step 1, written out in the printed line. Print the resolved path, never the `${...}` token: a skill body read as a file is not substituted by the host. Each `/loop` firing reads that file and runs Steps 2 to 4 itself; it does not invoke this skill through the model. A quiet firing prints nothing, so the loop stays silent until something material changes.

## Limits

- `complete: false` in the snapshot means a repository's listing for one state hit `--limit`. Removals are not trusted and the baseline does not move.
- `gh pr list` does not return description or review text, work items, themes, requirement ids, or dependencies. These fields are compared only when a producer adds them to the snapshot rows; otherwise they stay unset and never change.
- The snapshot format and the delta rules are in `references/snapshot-contract.md`.
