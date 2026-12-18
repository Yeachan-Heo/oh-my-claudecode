---
name: skillify
description: Turn a repeatable workflow from the current session into a reusable OMC skill draft
---

# Skillify

Use this skill when the current session uncovered a repeatable workflow that should become a reusable OMC skill.

## Goal
Capture a successful multi-step workflow as a concrete skill draft instead of rediscovering it later.

## Quality Gate
Before extracting a skill, all three should be true:
- "Could someone Google this in 5 minutes?" → No.
- "Is this specific to this codebase, project, or workflow?" → Yes.
- "Did this take real debugging, design, or operational effort to discover?" → Yes.

Prefer skills that encode decision-making heuristics, constraints, pitfalls, and verification steps. Avoid generic snippets, boilerplate, or library usage examples that belong in normal documentation.

## Decision ladder
Before drafting anything, look at the skills that already exist (built-in,
`omc-learned`, `.omc/skills/`) and choose exactly one outcome:
1. update: an existing skill already covers this workflow; correct or refresh it.
2. extend: an existing skill covers most of it; add the missing steps or triggers.
3. deprecate: an existing skill is wrong or obsolete and this finding replaces
   it; mark it deprecated and point to the replacement.
4. split: one existing skill mixes two workflows; separate them.
5. create: no existing skill fits and the quality gate above passes.
6. none: the workflow is not repeatable, is generic, or you are not sure.

When in doubt, choose none. Changing an existing skill comes before creating a
new one.

## Workflow
1. Identify the repeatable task the session accomplished.
2. Extract:
   - inputs
   - ordered steps
   - success criteria
   - constraints / pitfalls
   - verification evidence
   - best target location for the skill
3. Decide whether the workflow belongs as:
   - a repo built-in skill
   - a user/project learned skill
   - documentation only
4. When drafting a learned skill file, output a complete skill file that starts with YAML frontmatter.
   - Never emit plain markdown-only skill files.
   - Do **not** write plain markdown without frontmatter.
   - Minimum frontmatter:
     ```yaml
     ---
     name: <skill-name>
     description: <one-line description>
     triggers:
       - <trigger-1>
       - <trigger-2>
     ---
     ```
   - Write learned/user/project skills to flat file-backed paths:
     - `${CLAUDE_CONFIG_DIR:-~/.claude}/skills/omc-learned/<skill-name>.md`
     - `.omc/skills/<skill-name>.md`
   - Remember that uncommitted skills are still worktree-local until committed or copied to a user-level directory.
5. Draft the rest of the skill file with clear triggers, steps, success criteria, and pitfalls.
   When the drafted skill enforces ordering or verification, read `references/enforcement-patterns.md`
   next to this SKILL.md and use one Iron Law, a rationalization table built from an observed failure,
   and a terminal state.
6. Point out anything still too fuzzy to encode safely.

## Rules
- Only capture workflows that are actually repeatable.
- Keep the skill practical and scoped.
- Prefer explicit success criteria over vague prose.
- If the workflow still has unresolved branching decisions, note them before drafting.
- Keep `omc-learned` as the storage directory name for compatibility; do not present it as the public invocation name.
- Do not capture steps that are environment-dependent, such as a missing binary or absent credentials. They describe the machine at that moment, not a repeatable workflow.
- Do not capture a negative claim such as "tool X does not work". Capture the fix that made it work, so the next run gets a method instead of a dead end.
- Do not capture transient errors that went away on a retry.
- Do not capture attempts that never produced a working method.
- A single fact is written to exactly one store, never copied into several.

## Output
- Decision ladder outcome (update, extend, deprecate, split, create or none) with the reason
- Proposed skill name
- Target location
- Draft workflow structure or complete skill file
- Verification or quality-gate notes
- Open questions, if any
