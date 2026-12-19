# Surface Impact

Used by `--worktree` mode. Each row names a kind of change, where it lives in the code, and where the docs describe it. Map every change in the diff to a row, then edit only the mapped pages.

| Kind of change | Where in code | Where in docs |
|---|---|---|
| CLI command or flag | `src/cli/index.ts` and the handler it dispatches to | `docs/REFERENCE.md`, in the section for that command |
| Skill added, renamed or retired | `skills/<name>/SKILL.md` frontmatter | `docs/REFERENCE.md` skill table and `## Skills (N Total)` heading; retired names in `docs/CLAUDE.md` and `docs/MIGRATION.md` |
| Skill `argument-hint` changed | `skills/<name>/SKILL.md` frontmatter | the command row for that skill in `docs/REFERENCE.md` |
| Agent added or removed | `agents/<name>.md` | `docs/REFERENCE.md` agent catalog and `## Agents (N Total)` heading |
| `OMC_*` variable added or changed | `process.env` reads under `src/` | the page for that feature; the key must be listed in `tests/fixtures/omc-env-inventory.json` |
| Default value changed | the constant or config default in `src/` | every page that quotes the default; a switch whose default flipped is a changed default |
| Hook event or behavior | `hooks/hooks.json` and `src/hooks/` | `docs/HOOKS.md` |
| New task shape that a skill routes | the skill's frontmatter and body | the router row in `skills/map/SKILL.md`; outside `docs/`, so report it |

Validation after editing, in the OMC repository: `npx vitest run tests/lint/docs-targets.test.ts tests/lint/docs-counts.test.ts tests/lint/omc-env-inventory.test.ts`. A failing gate is a finding to report, not a reason to change the test. In other repositories, run that project's own docs checks.
