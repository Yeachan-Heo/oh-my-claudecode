---
name: docs-audit
description: "Audit the OMC docs/ pages against the code, skill frontmatter, hooks and the env-var inventory, then refresh the stale, wrong or missing pages. Manual only; edits docs/ and never README."
argument-hint: "[docs-page-or-surface]"
disable-model-invocation: true
metadata:
  credits:
    source: qwen-code
    source-path: .qwen/skills/docs-audit-and-refresh
    license: Apache-2.0
    url: "https://github.com/QwenLM/qwen-code"
---

<!-- Ported from qwen-code .qwen/skills/docs-audit-and-refresh/SKILL.md and references/audit-checklist.md (Apache-2.0). Upstream consumers replaced with OMC surfaces. -->

# Docs Audit

## Overview

Audit `docs/` from the code outward: inspect the current implementation, find gaps or inaccuracies, and update the affected pages. The code, its tests, skill frontmatter, hooks and the env-var inventory are the authoritative source. The docs tree is a map of intended coverage, not proof that coverage is complete.

Read [references/checklist.md](references/checklist.md) before a broad audit.

## Workflow

### 1. Build a current-state inventory

- Commands and flags: `src/cli/index.ts` and the handlers it dispatches to.
- Skills: `skills/*/SKILL.md` frontmatter (`name`, `argument-hint`, `aliases`) and `commands/*.md`.
- Agents: `agents/*.md`.
- Hooks: `hooks/hooks.json` and `src/hooks/`.
- Env vars: `OMC_*` reads under `src/`, listed in `tests/fixtures/omc-env-inventory.json`, with their defaults.
- Use the docs tree as a map of intended coverage, not as proof of coverage.

### 2. Compare implementation against `docs/`

Look for three classes of issue:

- Missing: a shipped feature, setting, skill, command, hook or env var with no entry in `docs/`.
- Incorrect: a page contradicts the code, a test or the inventory.
- Stale: retired names, replaced keys, changed defaults, moved paths.

Prove each gap with repository evidence (`file:line`) before editing.

### 3. Prioritize by reader impact

Fix the highest-cost issues first:

1. Broken install, setup, auth, first-run or command flows
2. Wrong defaults, paths, env var names or switch behavior
3. Entirely missing docs for a shipped surface
4. Lower-impact clarity or organization

### 4. Refresh the docs

Update the smallest correct set of pages under `docs/`.

- Edit existing pages first. Add a page only for a clear, lasting gap.
- Keep examples aligned with the current command syntax and paths.
- Remove dead or misleading text instead of layering warnings on top.
- Edit only `docs/`. README.md is out of scope.

### 5. Validate the refresh

- Search `docs/` for old names and replaced config keys.
- Check neighboring pages for conflicting guidance.
- Re-read critical examples, commands and paths against the code or tests.
- Run the OMC lint gates that cover docs in the OMC repository:

  `npx vitest run tests/lint/docs-targets.test.ts tests/lint/docs-counts.test.ts tests/lint/omc-env-inventory.test.ts`

## OMC consumers of the docs

These surfaces repeat facts that the lint tests and the skill registry check. Fix the mechanical drift with the lint tests as the guide. Report wording drift and anything outside `docs/` to the user instead of editing it here.

- `docs/REFERENCE.md`: the `## Agents (N Total)` and `## Skills (N Total)` headings must equal the agent files and the skill directories (`tests/lint/docs-counts.test.ts`).
- `docs/CLAUDE.md`: the `**Retired in 5.0.0 (removed, not aliased):**` sentence is the list the docs lint checks for bare `/<name>` uses.
- `docs/MIGRATION.md`: the migration table maps retired and renamed names to their replacements.
- `skills/map/SKILL.md`: the router table. A new routed skill needs a row there.
- `tests/fixtures/omc-env-inventory.json`: every `OMC_*` variable read in `src/` needs an entry (`tests/lint/omc-env-inventory.test.ts`). A docs page that names an `OMC_*` variable missing from the inventory is a finding.

## Output

Reply with:

- the surfaces audited, one line each
- pages changed, one line each
- gaps found but not fixed, with the reason
- consumers outside `docs/` that drifted, with `file:line`
