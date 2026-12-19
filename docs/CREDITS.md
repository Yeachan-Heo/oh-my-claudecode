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
| `test-audit` skill | text | [openclaw](https://github.com/openclaw/openclaw) `.agents/skills/test-audit/CAMPAIGN.md` (MIT) | eight-step campaign procedure in `references/campaign.md`, wording adapted to OMC |
| `adversarial-qa` skill | mechanism | [oh-my-codex](https://github.com/Yeachan-Heo/oh-my-codex) `plugins/oh-my-codex/skills/ultraqa/SKILL.md` (MIT) | cycle, status lines and report contract of `ultraqa` |
| `adversarial-qa` skill | text | [openclaw](https://github.com/openclaw/openclaw) `.agents/skills/auto-qa/SKILL.md` (MIT) | repair campaign and ledger in `references/campaign.md`, adapted to OMC |
| `prompt-craft` skill | mechanism | [oh-my-pi](https://omp.sh) tool-prompt-optimization (MIT, Stencil Labs, Inc.) | method of `scripts/tool-prompt-probe.mjs`; writing rules from the same sources and system-prompts |
| `refactor` skill | idea | oh-my-openagent | refactor procedure, idea only; text written for OMC |
| `tech-debt-audit` skill | idea | oh-my-openagent | |
| `repo-hygiene` skill | text | [qwen-code](https://github.com/QwenLM/qwen-code) `.qwen/skills/repo-hygiene/` (Apache-2.0) | ported skill, see `NOTICE-qwen-code.md` |
| `find-simplifications` skill | text | [qwen-code](https://github.com/QwenLM/qwen-code) `.qwen/skills/find-simplifications/` (Apache-2.0) | ported skill, see `NOTICE-qwen-code.md` |
| `agent-reproduce-feature` skill | text | [qwen-code](https://github.com/QwenLM/qwen-code) `.qwen/skills/agent-reproduce-feature/` (Apache-2.0) | capture scripts ported; changes listed in `NOTICE-qwen-code.md` |
| `agent-reproduce-align` skill | text | [qwen-code](https://github.com/QwenLM/qwen-code) `.qwen/skills/agent-reproduce-align/` (Apache-2.0) | paired runner and trace comparison ported; changes listed in `NOTICE-qwen-code.md` |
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
| `ai-slop-cleaner` branch-delta focus | idea | pstack deslop | cleanup surface defaults to the slop the branch itself introduced |
| `src/features/watch-pr/policy.ts` | mechanism | pstack watch-pr | gate ordering, mergeability-unknown wait, no-checks confirmation window; pure reimplementation |
| `src/features/verification-ledger/ledger.ts` | mechanism | pstack orch ledger | verdict vocabulary, append-only TSV shape, formula-cell guard |
| `scripts/check-omc-playbooks.mjs` | mechanism | pstack check-playbooks | extends/anchor validation for project playbook extensions |
| `co-change` skill and `skills/co-change/scripts/check.mjs` | text | loom `.claude/skills/loom-change/SKILL.md` (Apache-2.0, Copyright 2026 ClickHouse, Inc.) | companion-file table layout and procedure wording |
