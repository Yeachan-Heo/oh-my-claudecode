# Credits

OMC stands on other projects. When a skill, workflow, or mechanism derives from
an external project's ideas, the derivation is recorded in three places:

1. the skill frontmatter `metadata.credits` block (machine-adjacent, ships with the skill),
2. the table below (human-readable registry), and
3. for ported code, a header comment in the ported file naming the design source.

Three borrowing kinds:

- **idea** — a concept or discipline re-expressed in OMC's own words and mechanisms; no text or code copied.
- **mechanism** — a behavioral design (state machine, contract, algorithm) reimplemented in OMC's codebase.
- **text** — wording carried over with permission of its license; the source license is noted in the row.

Two scopes, stated explicitly. **Skill/workflow ideas and mechanisms introduced
by recent work** are row-registered below; absence from the table asserts no
external derivation for those kinds. **Pre-existing code-level derivations are
documented in their own file headers** (each ported file names its source), and
are summarized once per upstream source here rather than file-by-file.

| OMC surface | Kind | Source | Notes |
| ----------- | ---- | ------ | ----- |
| `pr` summary visuals | idea | [show-me](https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md) (Dex Horthy, Humanlayer) | smallest visual that proves the change |
| `pr` merge-danger framing | idea | [mattpocock/skills](https://github.com/mattpocock/skills) | |
| `arena` skill | idea | pstack arena | N-candidate bakeoff re-expressed on OMC's Task fan-out and `omc team` worktree isolation |
| `interrogate` skill | idea | pstack interrogate | adversarial multi-reviewer panel re-expressed on OMC agents and providers |
| `pr-program` skill | port | [loopx](https://github.com/loopx-project/loopx) `skills/loopx-pr-program` (Apache-2.0): `scripts/diff_snapshot.py`, `references/snapshot-contract.md` | snapshot delta and completeness rules ported to Node; `gh pr list` as the only source |
| `babysit` skill | idea | pstack babysit | PR watch-and-fix loop; merge authority stays with the human |
| `models` skill | idea | pstack setup-pstack | setup wizard for OMC's existing `team.roleRouting` plus panel-diversity guidance |
| `create-formal-verification-skill` skill | idea | pstack create-formal-verification-skill | TLA+/Lean/Kani selection method and one-property-per-skill discipline |
| `maintain-formal-verification-skill` skill | idea | pstack maintain-formal-verification-skill | drift re-sync procedure for formal verification skills |
| `statechart` skill | idea | pstack statechart | TLA+ model checking with a Mermaid statechart and shortest paths to broken rules |
| `create-verification-skill` skill | idea | pstack create-verification-skill | project verify-skill generation, commands discovered by execution, feature map |
| `maintain-verification-skill` skill | idea | pstack maintain-verification-skill | verify-skill drift re-sync |
| `why` skill | idea | pstack why | multi-source investigation epistemics; human-rulings-verbatim rule |
| `how` skill | idea | pstack how | explorer/explainer two-pass subsystem walkthrough |
| `correct` skill | idea | pstack correct | repeated-mistake elimination ladder (lint > type > runtime > script > text) |
| `blast-radius` skill | idea | pstack blast-radius | dependents mapping and classification with executed proof |
| `architect` skill | idea | pstack architect | parallel design exploration with accepted-deviations register |
| `figure-it-out` skill | idea | pstack figure-it-out | bespoke playbook designer, stored under `.omc/playbooks/` |
| `show-me-your-work` skill | idea | pstack show-me-your-work | TSV decision trail with formula-cell guard |
| `technical-writing` skill | idea | pstack technical-writing | layered prose standard for shipping surfaces |
| `typescript-best-practices` skill | idea | pstack typescript-best-practices | TS syntax grounding for type-system discipline |
| `teach` skill | idea | pstack teach | how+why composition with a landing check |
| `bro` skill | idea | pstack bro | plain-language restatement keeping every fact |
| `sharpen` skill | idea | pstack sharpen | task aiming: consumer, done-check, non-goals, expert lens |
| `reframe` skill | idea | pstack reframe | expert vocabulary for what the user is building: disambiguate, 8-12 terms, neighboring fields, rewrite |
| `in-your-own-words` skill | idea | pstack in-your-own-words | goal/problem/success playback before work starts |
| `recall` skill | idea | pstack recall | artifact-first context recovery in trust order |
| `ketchup` skill | idea | pstack ketchup | session catch-up with executive summary and status lines |
| `ketchup-video` skill | idea | pstack ketchup-video | session catch-up as a short subtitled slide video |
| `what-did-i-get-done` skill | idea | pstack what-did-i-get-done | authored-commit summaries grouped by theme |
| `fix-ci` skill | idea | pstack fix-ci | real/flaky/environmental CI failure classification |
| `fix-merge-conflicts` skill | idea | pstack fix-merge-conflicts | both-intent-preserving non-interactive resolution |
| `get-pr-comments` skill | idea | pstack get-pr-comments | review-thread dedupe and fix/dismiss/ask triage |
| `api-design` skill | text | cline `sdk/examples/plugins/agents-squad/skills/api-design.md` (Apache-2.0) | seven API review sections, adapted to list violations only |
| `string-review` skill | text | gemini-cli `.gemini/skills/string-reviewer/SKILL.md` (Apache-2.0) | string checklist and result format, adapted to OMC places and GLOSSARY.md |
| `refine` skill and `skills/refine/references/rubrics.json` | text | [claude-octopus](https://github.com/nyldn/claude-octopus) `config/refinement-rubrics.md` (MIT) | rubric profiles, weights, 0-4 scale, criterion minimum 3 and target 95; PRD categories only, from `commands/prd-score.md` (MIT); its sub-checks are not used |
| `ai-slop-cleaner` branch-delta focus | idea | pstack deslop | cleanup surface defaults to the slop the branch itself introduced |
| `src/features/watch-pr/policy.ts` | mechanism | pstack watch-pr | gate ordering, mergeability-unknown wait, no-checks confirmation window; pure reimplementation |
| `src/features/verification-ledger/ledger.ts` | mechanism | pstack orch ledger | verdict vocabulary, append-only TSV shape, formula-cell guard |
| `scripts/check-omc-playbooks.mjs` | mechanism | pstack check-playbooks | extends/anchor validation for project playbook extensions |
| `co-change` skill and `skills/co-change/scripts/check.mjs` | text | loom `.claude/skills/loom-change/SKILL.md` (Apache-2.0, Copyright 2026 ClickHouse, Inc.) | companion-file table layout and procedure wording |
| `graph-design` skill | text | zeroshot `npm/zeroshot/skills/zeroshot-graph-design/SKILL.md` (MIT, The Open Engine Company) | guided interview, node kinds and acceptance steps, adapted to OMC graph descriptors |
| `review` skill units (`skills/review/references/units.md`) | text | zeroshot `native_v2_templates/code_review/triage.md`, `unit_review.md` and `unit_design.md` (MIT) | triage and per-unit error and design briefs |
| `review` skill angles 1d and 1e (`skills/review/references/angles.md`) | text | qwen-code `packages/cli/src/commands/review/lib/agent-briefs.ts` (Apache-2.0) | language pitfalls and wrapper routing briefs |
| `src/features/review-plan/plan.ts` | mechanism | qwen-code `packages/cli/src/commands/review/lib/diff-plan.ts` (Apache-2.0); zeroshot `triage.md` (MIT) | wrapper vocabulary and substring match; unit grouping by pair and directory |
