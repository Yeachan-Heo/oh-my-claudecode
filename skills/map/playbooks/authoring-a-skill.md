# Authoring or modifying a skill

Native owner: [skill](../../skill/SKILL.md). Selection returns an authoring procedure. It does not edit a skill, standing rules, configuration, or permissions.

## Procedure

1. Identify the approved target and scope. Use the native skill author's add or edit workflow for project or user skills. Bundled skills are read-only through that manager. A repository maintainer's explicit source-change request can instead route through [execute](../../execute/SKILL.md).
2. Name the decision the skill should change. Keep only instructions that affect that decision. Prefer types, configuration, an existing README, or a deterministic check to another repeated prose rule. Link to a native skill by path instead of restating its doctrine.
3. Use [technical-writing](../../technical-writing/SKILL.md) and its unslop mode for the wording. Match the voice to the task. Explain a rule only when it would otherwise be confusing. A recurring workflow without a home is a proposed new skill, not authority to install one.
4. Validate the real file. Frontmatter must contain `name` and `description`. Referenced files must exist, cross-skill links must resolve, and model or tool assumptions must match the host.
5. For structural changes, run behavior cases for selection, validation, and referenced resources. Subjective wording alone need not trigger a paid evaluation. Keep authoring separate from [review](../../review/SKILL.md) and [verify](../../verify/SKILL.md).
6. If publishing is separately authorized, use [opening a PR](opening-a-pr.md). Otherwise return the source changes and validation evidence without a commit or PR.

## Availability and boundaries

The source's IDE-specific built-in skill creator is not a shipped dependency. Use the native skill workflow or disclose an unavailable authoring capability. Never treat this recipe as approval to edit standing instructions, permission settings, global configuration, credentials, or another owner's files.

Return the skill's purpose, key decisions, validation commands and outcomes, and any unresolved links or host limits.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/authoring-a-skill.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
