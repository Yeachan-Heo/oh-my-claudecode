---
name: co-change
description: Lists the files a change must also touch in the same PR, from the repo's co-change table, and checks the diff against that list. Use before the first edit of a new skill, op, setting, table or flag, and again before opening the PR.
argument-hint: "[--base <ref>]"
disable-model-invocation: true
metadata:
  credits:
    change-table: loom
    url: "https://github.com/ClickHouse/loom"
---

# Co-change

A change often needs companion edits in the same PR: a new skill needs its manifest entry, its registry entry and the count tests. This skill finds the rule for your change before the first edit and checks the diff before the PR is opened.

## The table

The table is `.omc/co-change.json` in the repo root:

```json
{"rules":[{"id":"new-skill","when":["skills/*/SKILL.md"],"also":[{"glob":".claude-plugin/plugin.json","why":"manifest lists every skill"}],"commands":["npx vitest run tests/lint/plugin-manifest-parity.test.ts"],"material":false}]}
```

- `when`: globs over changed paths. A rule fires when any changed file matches one of them.
- `also`: files that must change in the same diff, each with the reason it is there.
- `commands`: checks to run before the PR.
- `material: true`: the PR body must carry the design: what, why, alternatives and their cost, migration.

The OMC repo's table is `references/omc-repo.json`. Pass it with `--table` instead of writing a copy.

## Procedure

1. Read the table. Find every rule whose `when` matches the change you are about to make. Read its `also` list and `commands` before the first edit.
2. Make the change and its companion edits together. A file from `also` that the change does not need is still a decision: name it and say why it is skipped in the PR body.
3. Locate the check first. Run this command; its output is the absolute skill directory, `<skill>`. If it prints nothing, report that the skill files were not found and stop.

   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/co-change" "${OMC_PLUGIN_ROOT:-}/skills/co-change"; do [ -f "$H/scripts/check.mjs" ] && break; H=; done; echo "$H"
   ```

   From the repo root run `node "<skill>/scripts/check.mjs" --base <ref> --table <path>`. `--base` defaults to `origin/main`, `--table` to `.omc/co-change.json`. Exit 0 means nothing is missing. Exit 1 lists the companion files still missing. Exit 2 means the table is missing or malformed.
4. Run the `commands` of every fired rule and report the results.
5. For a `material: true` rule, the PR body carries the design before the PR is opened.

## No table yet

If the repo has no `.omc/co-change.json`, propose a table built from files that changed together in the last 20 commits (`git log -20 --name-only`). Show it and write it only after the user agrees.

## Limits

- `check.mjs` reads committed changes between `<ref>` and HEAD, plus untracked files. Uncommitted edits to tracked files are not checked; commit first or review them by hand.
- A `when` glob that matches every edit to an existing skill also lists the registration files. Check the list, skip what does not apply, and say so.
