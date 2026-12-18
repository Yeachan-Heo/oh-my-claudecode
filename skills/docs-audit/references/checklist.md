<!-- Ported from qwen-code .qwen/skills/docs-audit-and-refresh/references/audit-checklist.md (Apache-2.0). Upstream consumers replaced with OMC surfaces. -->

# Docs Audit Checklist

## Surfaces to inspect

- `src/cli/**`: commands, flags, prompts and CLI-facing output. Pages: `docs/REFERENCE.md`, `docs/GETTING-STARTED.md`.
- `skills/*/SKILL.md` and `commands/*.md`: skill names, `argument-hint` flags, aliases. Page: the skill table in `docs/REFERENCE.md`.
- `agents/*.md`: the agent catalog. Page: `docs/REFERENCE.md`.
- `hooks/hooks.json` and `src/hooks/**`: hook events and their behavior. Page: `docs/HOOKS.md`.
- `src/**` `OMC_*` reads and their defaults. Pages naming the variable; the inventory is `tests/fixtures/omc-env-inventory.json`.
- `src/workflow/**` and `src/alias-retirement/**`: retired and aliased names. Pages: `docs/CLAUDE.md`, `docs/MIGRATION.md`.
- `docs/shared/**`: shared fragments that other pages include.

## Gap detection questions

- Does a visible feature exist in code but have no page or section in `docs/`?
- Does a page mention a command, flag, env var, skill or path that no longer exists?
- Do examples still match the current command syntax and file layout?
- Do several pages describe the same behavior inconsistently?

## Common drift patterns

- Renamed or removed skills, commands, flags or env vars
- Changed defaults, including a switch that now defaults to OFF
- New or removed hook events
- Heading counts that no longer match the directories
- Retired names still presented as current

## Output standard

- Prefer a few precise edits over a speculative rewrite.
- Summarize what was missing, wrong or stale, with `file:line` evidence.
- If the audit finds a larger reorganization, fix the highest-impact inaccuracies first and list the remaining work.
