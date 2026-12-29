---
name: skill-router
description: "Load one on-demand OMC skill when no listed skill fits a specialised request: diagrams, other-model advice, tracing, PR/CI/stacks, session recall/memory, docs/tech writing, benchmarks/formal checks, HUD/notifications, principles/teaching."
argument-hint: "[task or --load <skill>]"
---

# Skill Router

Use this skill when a task needs one of OMC's on-demand skills, including when another skill names a skill that is not in the model-invoked list. The catalog is the only source of allowed names.

1. Read `${CLAUDE_SKILL_DIR}/catalog.md`.
2. Choose one entry whose name or description matches the task. If the invocation args start with `--load <name>`, load that catalog entry exactly and treat any remainder after `--` as its arguments. If no entry fits, say so and stop. Do not load a skill that is not in the catalog.
3. Resolve the full body path:

   ```bash
   node "${CLAUDE_SKILL_DIR}/resolve.mjs" <name>
   ```

   Read the printed path. In a plugin install it points at `skill-bodies/<name>/SKILL.md`; in a source or standalone install it points at `skills/<name>/SKILL.md`. The script follows an `omc-full-body` shim when needed and rejects names not in the catalog. If it exits non-zero because the skill is disabled, report that the skill is disabled (including the enable command from the error) and do not read the skill body another way.
4. Follow the loaded body as the instructions for the current task, preserving its approval and permission boundaries. Loading a body does not execute it or approve its actions.

Do not call the Skill tool for a catalog skill: these skills have `disable-model-invocation: true`. If the loaded body names another catalog skill, come back to this router to load it.
