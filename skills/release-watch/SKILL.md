---
name: release-watch
description: Watch a published release for 24 hours (CI, npm dist-tags, new issues, custom probes) and report each surface with evidence. Manual; resumable across sessions.
argument-hint: "start --repo OWNER/REPO --tag TAG [--package NAME] [--window-hours 24] | sweep [--probe-json ARGV]... TAG"
disable-model-invocation: true
---

# Release Watch

A release is not finished when its publish command returns. This skill keeps a published tag under observation for a window (24 hours by default), checks what users receive, and reports each surface with its evidence. It never publishes, tags, merges or edits code. A repair loads `fix-ci`, `get-pr-comments` or `fix-merge-conflicts` through `skill-router` for a PR, or goes through the regular `release` flow for a new version.

## Identity of the release

Pin the release before the first sweep: the tag, the commit it resolves to, and the npm package and version when one is published. `start` records these and refuses a tag that does not resolve to a commit on GitHub. Every sweep reads the tag from GitHub again, not from the local clone, and fails `source-ci` when the tag points to another commit than the pinned one. A tag that cannot be read (deleted, or GitHub unreachable) is `unavailable`, a coverage gap, not a failure.

## Surfaces

`sweep` prints a `surfaces` array. Each entry has `name`, `status` and `evidence`.

| Surface | What is checked | Status meaning |
|---|---|---|
| `source-ci` | the tag on GitHub (`gh api repos/<repo>/git/ref/tags/<tag>`, an annotated tag peeled to its commit), then `gh run list --commit <sha>` | `fail` when the tag points to another commit than the one `start` pinned, and on any completed run that did not succeed, including a late failure. `pending` while runs are queued or none exist yet. |
| `npm` (only with `--package`) | `npm view <name>@<version>`, and the `latest` dist-tag | `pending` on E404 (not in the registry yet) or when `latest` points elsewhere. |
| `new-issues` | issues opened since the start (`gh issue list --search "created:>=..."`) | `pending` while an issue opened since the start has not been recorded with `triage`. |
| `probe-N` (from `--probe-json`) | the argv run without a shell in a fresh temporary directory | `fail` with `exit:N` on a non-zero exit. |

Statuses are `ok`, `pending`, `fail` and `unavailable`. `unavailable` means the check could not run: `gh` is not logged in, the network is down, or a command is missing. It is a coverage gap, never health. The window stays open and the surface is listed in `coverage_gaps`.

## Window and cadence

The window opens at `start` and closes at `window_open_until`. It is done only when every surface is `ok`, the window has ended, and no check was missed. The script sets the next check from the state of the sweep:

- an unsettled release (any `fail`, `pending`, or a new finding): every 45 s, at any age of the release;
- a steady first hour: every 180 s;
- hours 1 to 6: every 1800 s;
- hours 6 to 24: every 7200 s.

A finding late in the window returns the cadence to 45 s until the surface settles.

`missed_checks` counts checks that were due and not run. A sweep that finds its schedule overdue by more than one interval counts them and reports the window as open. Never present an overdue window as clean.

A window with missed checks cannot be done until they are acknowledged. After you have judged the gaps, run `sweep TAG --acknowledge-gaps`: the count is cleared, the gaps are kept in `history` as `acknowledged_gaps`, and a finished window is reported done when every surface is `ok`.

## Running the watch

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/release-watch" "${OMC_PLUGIN_ROOT:-}/skills/release-watch"; do [ -f "$H/scripts/release-watch.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/release-watch.mjs" start --repo OWNER/REPO --tag v1.2.3 --package example-pkg --window-hours 24
```

- `--repo` (required): `OWNER/REPO`.
- `--tag` (required): the release tag. It must be a semver version (`v1.2.3`) when `--package` is given.
- `--package`: the npm package name. Adds the `npm` surface.
- `--probe-json` (`sweep` only, repeatable): a JSON array of argv, for example `["node","/abs/path/to/checkout/scripts/smoke.mjs"]`. The probe runs in a fresh temporary directory, not in the checkout, so a relative path such as `scripts/smoke.mjs` does not resolve: give an absolute path, or a command that needs no checkout. A non-zero exit is a failure. Add it only when the user gave their own probe; otherwise leave it out of every sweep command and from the `/loop` prompt.
- `--window-hours`: 1 to 24. Default 24.

`start` refuses a second watch for the same tag in the same repository. To observe again, sweep the existing one.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/release-watch" "${OMC_PLUGIN_ROOT:-}/skills/release-watch"; do [ -f "$H/scripts/release-watch.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/release-watch.mjs" sweep v1.2.3
```

A sweep prints JSON and exits 1 when a surface failed. It runs only the probes given on its own command line; probes are not stored, so pass them to every sweep, `start` refuses the option. The state lives in `release-watch/<owner>/<repo>/<tag>.json` under the OMC state root of the repository where `start` ran (`.omc/` at its top level, or `OMC_STATE_DIR`), so a later session resumes the same schedule. The repository is part of the state key, so two repositories sharing a workspace state root can watch the same tag independently; pass `--repo OWNER/REPO` to `sweep` or `triage` to select one when more than one watch exists for the tag.

An issue opened since the start stays pending until it is recorded as triaged. Record its number, and the `new-issues` surface settles on the next sweep:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/release-watch" "${OMC_PLUGIN_ROOT:-}/skills/release-watch"; do [ -f "$H/scripts/release-watch.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/release-watch.mjs" triage v1.2.3 7
```

## Waiting between checks

- In one session, wait at most 60 seconds per call so steering and progress stay responsive.
- For longer gaps, set a repeating check with a text prompt: `/loop` with the whole sweep block above, locator line included (add `--probe-json` only when the user gave their own probe), and the instruction "run this bash block and report the result". A scheduled run executes only model-invocable skills; this skill is manual, so the prompt carries the script command, not the skill. Each run starts a fresh shell, so the locator is needed in every run.
- A repeating check stops when the session closes. A scheduled task expires after 30 days.
- If the session closes before the window ends, the report says `window open, next check <time>`, using `next_check_at`. It never says clean.

## Telling the causes apart

Give each finding its own line in the report:

- **Release regression**: the tagged commit fails CI, or the published package fails a probe. Name the failing run or probe and the commit.
- **Pre-release state**: the release is not visible yet (`npm` E404, or `latest` still on an older version while the registry catches up). Not a regression; keep watching.
- **Operational failure**: `gh` not logged in, no network, a probe command missing. These are `unavailable`; the window stays open and the fix belongs to the user.

A warning alone is not a regression. Check the published artifact before calling it one.

## Repairs

- A regression in an open PR: load `fix-ci` through `skill-router` for a red check, `get-pr-comments` through `skill-router` for a review finding (triage, then `execute` for the fix), or `fix-merge-conflicts` through `skill-router` for a conflict (merge commit only; no rebase, no force-push). Never merge, rebase, force-push, or approve from this skill. The full loop to merge-ready is in [map](../map/SKILL.md#drive-a-pr-to-merge-ready).
- A regression in a published version: ship the next patch version through the regular `release` flow. Published versions and existing tags stay immutable.
- After a repair ships, start a new watch for the new tag.

## Report

End each sweep report with:

- the release identity: tag, commit, package version;
- each surface with its status and evidence;
- `window open` or `window done`, with `window_open_until`, `next_check_at` and `missed_checks`;
- the coverage gaps;
- the exact commands run.

Never print tokens or the bodies of private reports. The script reads no credentials: `gh` and `npm` use the user's own login.
