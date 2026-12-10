### Authoring or modifying a skill

**You own the skill's voice.**

1. Use the `skillify` skill when extracting a skill from a session, or the
   `skill` skill for local skill management. Follow OMC's shipped
   `SKILL.md` conventions: YAML frontmatter with `name` and `description`,
   optional `aliases`, `level`, and `metadata.credits`.
2. Validate the skill: frontmatter parses, referenced files exist, cross-skill
   links resolve. Run the repo's skill lints (`npm run test:run` includes the
   manifest parity and skill-map checks).
3. Test cases if structural. Skip if subjective.
4. Run **Opening a PR**.

When in doubt, delete. Keep only prose that changes a decision. Tell it to do
the thing and skip the reason. Explain only when the rule is confusing
without one. Match tone to scope. Point at structural sources (types,
READMEs, config) per **Encode Lessons in Structure** in `principles`.
Delegate to other skills by name. Do not restate. A workflow you keep hitting
but is not captured → propose a new skill.

**Reply:** summary of the skill, key design decisions, validation notes.
