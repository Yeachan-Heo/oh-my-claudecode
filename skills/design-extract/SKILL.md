---
name: design-extract
description: "Extract design tokens, components and product architecture from existing code, with a deterministic token script, a component inventory, and C4, PRD and stories that cite their files."
disable-model-invocation: true
---

<!-- Confidence scheme adapted from claude-octopus (MIT), .claude/skills/extract-skill/SKILL.md. -->

# Design extract

Turn an existing product into first-party design and product records. Every claim names the file it came from. Use it when a surface has no `DESIGN.md` yet (the "extract existing system first" branch of `ui-design-qa`), or when a codebase needs an architecture and PRD written from what it does.

If you loaded this file with the Read tool, `${CLAUDE_SKILL_DIR}` stays as written. Then read every `${CLAUDE_SKILL_DIR}/references/` path from `$CLAUDE_PLUGIN_ROOT/skills/design-extract/references/`, and the scripts from `$CLAUDE_PLUGIN_ROOT/scripts/`.

## Steps

1. **Intent and scope.** Ask what the extraction is for and which parts are in scope. Default: the whole repository, read-only.
2. **Tokens.** Run the script, then follow `${CLAUDE_SKILL_DIR}/references/tokens.md`:
   ```sh
   node "${CLAUDE_PLUGIN_ROOT}/scripts/extract-tokens.mjs" --project <repo> --out design-extract
   ```
   With computed colours from a browser MCP (optional), save them as a JSON array to `design-extract/90_evidence/colors.json` and run `node "${CLAUDE_PLUGIN_ROOT}/scripts/cluster-colors.mjs" --in design-extract/90_evidence/colors.json --out design-extract/10_design/clusters.json`.
3. **Components.** Follow `${CLAUDE_SKILL_DIR}/references/components.md`.
4. **Product and architecture.** Follow `${CLAUDE_SKILL_DIR}/references/product.md`.
5. **Layout and evidence.** Write files as `${CLAUDE_SKILL_DIR}/references/output-layout.md` says.

## Confidence

| Source | Confidence |
|---|---|
| `tailwind.config.*`, `theme.*`, `tokens.json` (code defined) | 0.95 |
| CSS custom properties in `:root` | 0.90 |
| Computed styles from a browser MCP | 0.60 |
| Inferred (colour clustering, scale detection) | 0.40 to 0.60 |

The higher confidence wins a conflict. Every conflict goes to `design-extract/90_evidence/conflicts.md`; resolve it there or list it as open in `extraction-log.md`.

## Rules

- Read-only on the source tree. Write only to the output directory.
- Every token, component and requirement names its file, and its line when you have one.
- Mark what you cannot read as `unknown`. Never fill a gap with a guess.
- Do not copy third-party design material or secrets into the output.
- Load each fragment when its step starts, not before.
- The scripts never run project code. They read literal values only.

## Done when

- `tokens.json` and `conflicts.md` exist, and every conflict is resolved or listed as open.
- `components.json` and `components.csv` describe the same records.
- Each product file you wrote lists its sources, and `extraction-log.md` has one entry per step you ran.

Task: {{ARGUMENTS}}
