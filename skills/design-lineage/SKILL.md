---
name: design-lineage
description: Record design documents as a revision chain per branch and check that chain and recent designs against the code. Manual entry point.
argument-hint: "new --title <text> | list --branch <name> | chain <file> | check | drift"
disable-model-invocation: true
---

# Design lineage

Record each design document as a new revision linked to the previous revision on the same branch. A revision is never edited in place; a change of design is a new revision.

## Where revisions live

Revisions are files in `<omcRoot>/designs/`. The helper resolves `<omcRoot>` the same way as the rest of OMC, including `OMC_STATE_DIR`. Designs stay out of `.omc/plans/`: plans belong to the planner, and this register must survive between sessions. The designs folder belongs to the state root: every repository that shares that state root sees the same revisions, and a revision matches the current branch by name only.

File name: `{user}-{branch}-design-{YYYYMMDD-HHmmss}.md`, with `/` in the branch name replaced by `-`. A second revision in the same second gets `-2`, `-3`, and so on. With no commit yet (no HEAD) the branch is `no-branch`.

Frontmatter: `branch`, `user`, `created` (local time, ISO, no offset) and `supersedes` (the previous revision on the same branch; absent for the first one). The frontmatter keeps the real branch name.

## Commands

Helper: the first of `CLAUDE_PLUGIN_ROOT` and `OMC_PLUGIN_ROOT` that holds it (a compacted install may set only the second):

```bash
for root in "${CLAUDE_PLUGIN_ROOT}" "${OMC_PLUGIN_ROOT:-}"; do [ -f "$root/skills/design-lineage/revisions.mjs" ] && break; done
node "$root/skills/design-lineage/revisions.mjs" <command>
```

Run it from the project directory, or pass `--project-root <dir>`.

- `new --title <text> [--body-file <file>]`: writes a revision and prints its path. To write a full document, write the body to a temporary file first and pass it with `--body-file`; the helper adds the frontmatter in front of it.
- `list [--branch <name>]`: newest first, for the current branch by default. It prints each revision's time and its full path, shows at most 50 revisions, and says how many older ones were left out.
- `chain <file>`: the chain from the oldest revision to the given one. Fails when a link is missing or the chain loops.
- `check`: checks every revision. Exit code 1 with one line per problem: `missing` (the revision named by `supersedes` does not exist), `different branches` (the target is on another branch), `cycle` (the chain loops, including a revision that supersedes itself). Exit code 0 prints `ok`.

## Drift check

Use this when the user asks whether the code still matches the design.

1. Run `list` for the current branch and open at most 3 of its revisions, newest first, by the full paths it prints.
2. Compare what each design says with the code now. Look at the files the design names.
3. Write the report to `drift-<YYYYMMDD-HHmmss>.md` in the designs folder that the paths from `list` are in. Each mismatch gets a line with the design file, the code file and line, and what differs. The report has no frontmatter, so the helper does not count it as a revision.
4. Do not change the design documents during a drift check.

When you show results to the user, show at most 10 of them.

## Rules

- Never edit or delete a revision. Write a new one with `new`, then `check`.
- Do not write a revision for a branch you are not on. Switch the branch first.
- Report `check` problems as they are; do not repair the chain by hand without asking the user.
