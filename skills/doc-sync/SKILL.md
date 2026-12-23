---
name: doc-sync
description: "Post-ship documentation sync. Reconciles README and project docs with the shipped diff: stale paths, versions, and counts, plus a report of narrative sections that need the user's decision."
argument-hint: "[--base REF] [--worktree]"
disable-model-invocation: true
---

# Doc Sync

Run this after a change ships to bring the project's markdown back in line with the diff. The scanner does the mechanical part and prints JSON. You read the JSON, make only the safe edits, and ask the user about everything else.

## Caps

- At most 30 markdown files, depth 2. A `--doc` page is exempt from both limits, but it must be a tracked Markdown file of this repository. The scanner lists tracked files only, and skips `node_modules`, `.git`, `vendor`, `.claude` and `.omc`. If it reports `capped: true`, say which files were not scanned.
- Never edit a document the scanner marks `dirty: true`. Someone is editing it. Name it in the report.
- Never edit a `risky_sections` heading or the prose under it. Ask the user.
- CHANGELOG entries are append-only. Never delete or rewrite an existing entry.
- No commit and no `gh pr edit` unless the user approves in this session.

## Mode: `--worktree`

Use this mode when the change is not committed yet. The start point is the uncommitted work, not the base branch.

1. Read the change: `git status --short`, then `git diff HEAD --stat`, then `git diff HEAD` for the files that matter. `git diff HEAD` also covers staged edits, which a diff against the index alone misses. A new untracked file is part of the change; read it directly.
2. Derive the documentation impact from the diff: new or renamed commands and flags, `OMC_*` keys, default values, hooks, skills and agents. Map each one to its page with [references/surface-impact.md](references/surface-impact.md).
3. Run the scanner command from Step 1 with `--base HEAD` appended, so no base lookup can fail, and with `--doc <page>` for every page that item 2 maps. The scanner reports a `--doc` page even past the 30-file cap, so the cap cannot hide it. Use only the `dirty`, `risky_sections` and `capped` fields of those pages. If the scanner rejects a `--doc` path (it is not a tracked Markdown file of this repository), skip editing only that page and report it. The other mapped pages are still updated. Ignore `stale`: it compares committed history with the base and cannot see uncommitted changes. The `warning` about an empty diff is expected in this mode and does not stop the run.
4. A mapped doc with `dirty: true` belongs to someone else: name it in the report and do not edit it. A mapped doc with a heading in `risky_sections`: do not edit that section; Step 3 asks the user about it.
5. Apply Step 2 to the mapped pages from item 2 in place of the `stale` list: update the rows and counts that name the changed item, quoting the new value from the diff. Step 2's other rules stay as written.
6. Steps 3 to 6 apply unchanged. Step 7 applies unchanged: commit only with approval, and its `pr-section` call is the one scanner use after item 3.

## Step 1: Scan

Run the scanner from the repository. Pass `--base REF` only when the user names a base.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/doc-sync" "${OMC_PLUGIN_ROOT:-}/skills/doc-sync"; do [ -f "$H/scripts/doc-sync-scan.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/doc-sync-scan.mjs" scan
```

The base is `HEAD~1` on `main` or `master`. On any other branch it is the merge base with the first of `main`, `master`, `origin/HEAD`, `origin/main`, `origin/master` that exists. If no base exists, the scanner exits 1 before anything is edited. Tell the user to fetch the default branch and rerun. Do not guess a base.

Outside `--worktree` mode, if the output has a `warning`, stop: the diff is empty, so the scan says nothing about the change. Ask the user for the base and rerun with `--base REF`. Do not report the docs as clean.

The output has `base`, `diff_stat`, `capped`, and `docs`, and `warning` when the diff is empty. Each doc has `path`, `dirty`, `risky_sections`, and `stale`. Each `stale` entry is `{kind, old, new}`, where `kind` is `path` (a renamed or deleted file mentioned in backticks, quotes, or a link) or `version` (an old version string that changed in `package.json`, `pyproject.toml`, `Cargo.toml`, or `VERSION`).

## Step 2: Mechanical fixes

For each doc with `dirty: false` and non-empty `stale`, read the doc and decide whether each hit is a reference to the old thing:

- `path` with a `new` value: replace the old path with the new one at the mention. A `path` with `new: null` (deleted file) is not auto-fixed; report it.
- `version`: replace the old version only where it names the project's current version, for example an install line or a badge. A version in a historical changelog entry is not current; leave it.
- Table rows and counts that name the changed item: update them to match `diff_stat`.

Keep the exact list of files you changed. Do not reflow paragraphs or reword sentences while fixing a reference.

## Step 3: Risky sections

If `risky_sections` is non-empty, do not edit that section. Present it to the user as a numbered list, with the file, the heading, and the change that the diff suggests:

```
The following sections need a decision. I will not edit them.
1. README.md ## Security: the diff adds an auth endpoint that the section does not describe.
Approve which items to update? (numbers, or "skip all")
```

Wait for the answer before touching any listed section.

## Step 4: CHANGELOG voice

If the project keeps a CHANGELOG, add new entries for the shipped change at the top of the current unreleased section, following [changelog-polish](references/changelog-polish.md). Append only.

## Step 5: Consistency

Run the checks in [consistency-checks](references/consistency-checks.md). They compare version strings, feature lists, links, and counts across the docs. Fix only what Step 2 allows. Report the rest.

## Step 6: Report

Reply with:

- files changed, with one line each
- files skipped because they were dirty, and the reason
- risky sections awaiting the user's decision
- stale findings you did not fix, with the reason
- consistency checks that failed and were not fixed
- `capped: true` if it applied

## Step 7: Commit and PR summary (only with approval)

Only after the user approves in this session:

1. Commit the files from Step 2 and Step 4 with the message `docs: post-ship documentation sync`. Add each path by name.
2. If the branch has an open PR, build the summary section from the report and splice it into the PR body. The splice keeps one marker pair and gives the same result when rerun:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/doc-sync" "${OMC_PLUGIN_ROOT:-}/skills/doc-sync"; do [ -f "$H/scripts/doc-sync-scan.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/doc-sync-scan.mjs" pr-section --body-file "$BODY" --section-file "$SECTION" > "$NEW_BODY"
```

Then run `gh pr edit <number> --body-file "$NEW_BODY"` only if the user approves that edit too. Without approval, leave the PR untouched and print the section for the user to paste.
