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
| `agent-quality` skill | text | [hermes-agent](https://github.com/NousResearch/hermes-agent) (Nous Research, MIT) | troubleshooting checklist from `apps/docs/content/en/guides/troubleshooting-agent-quality.md`, rewritten for Claude Code and OMC commands |
| `pr` summary visuals | idea | [show-me](https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md) (Dex Horthy, Humanlayer) | smallest visual that proves the change |
| `pr` merge-danger framing | idea | [mattpocock/skills](https://github.com/mattpocock/skills) | |
| `arena` skill | idea | pstack arena | N-candidate bakeoff re-expressed on OMC's Task fan-out and `omc team` worktree isolation |
| `interrogate` skill | idea | pstack interrogate | adversarial multi-reviewer panel re-expressed on OMC agents and providers |
| `pr-program` skill | port | [loopx](https://github.com/loopx-project/loopx) `skills/loopx-pr-program` (Apache-2.0): `scripts/diff_snapshot.py`, `references/snapshot-contract.md` | snapshot delta and completeness rules ported to Node; `gh pr list` as the only source |
| `connectors` skill and `omc connectors` | port | [loopx](https://github.com/loopx-project/loopx) `capabilities/value_connectors` (Apache-2.0): route table, brief, signal card and publish gate; [Agent-Reach](https://github.com/Panniantong/agent-reach) (MIT): `doctor --json` envelope and channel statuses | route boundaries, evidence-card schema and publish-gate rules ported to TypeScript; GitHub is read through `gh api` GET only |
| `babysit` skill | idea | pstack babysit | PR watch-and-fix loop; merge authority stays with the human |
| `models` skill | idea | pstack setup-pstack | setup wizard for OMC's existing `team.roleRouting` plus panel-diversity guidance |
| `create-formal-verification-skill` skill | idea | pstack create-formal-verification-skill | TLA+/Lean/Kani selection method and one-property-per-skill discipline |
| `maintain-formal-verification-skill` skill | idea | pstack maintain-formal-verification-skill | drift re-sync procedure for formal verification skills |
| `statechart` skill | idea | pstack statechart | TLA+ model checking with a Mermaid statechart and shortest paths to broken rules |
| `create-verification-skill` skill | idea | pstack create-verification-skill | project verify-skill generation, commands discovered by execution, feature map |
| `maintain-verification-skill` skill | idea | pstack maintain-verification-skill | verify-skill drift re-sync |
| `why` skill | idea | pstack why | multi-source investigation epistemics; human-rulings-verbatim rule |
| `how` skill | idea | pstack how | one read-only architectural exploration/explanation pass; present the delegate's explanation with only light edits |
| `correct` skill | idea | pstack correct | repeated-mistake elimination ladder (lint > type > runtime > script > text) |
| `blast-radius` skill | idea | pstack blast-radius | dependents mapping and classification with executed proof |
| `architect` skill | idea | pstack architect | parallel design exploration with accepted-deviations register |
| `figure-it-out` skill | idea | pstack figure-it-out | bespoke playbook designer, stored under `.omc/playbooks/` |
| `show-me-your-work` skill | idea | pstack show-me-your-work | TSV decision trail with formula-cell guard |
| `technical-writing` skill | idea | pstack technical-writing | layered prose standard for shipping surfaces |
| `typescript-best-practices` skill | idea | pstack typescript-best-practices | TS syntax grounding for type-system discipline |
| `compress-file` skill | text | [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT; copyright Mario Zechner, Can Bölük and Stencil Labs, Inc.; notice in `skills/compress-file/reference.md`) `packages/coding-agent/src/compress/prompts/system.md` and `request.md` | compression rules carried into `reference.md` (system.md); the nonce-tagged inert-data wrap of `compress-check.mjs` (system.md and request.md); the structural checks in `compress-check.mjs` (fences, placeholders, tags, numbers, modals) are OMC's own |
| `test-audit` skill | text | [openclaw](https://github.com/openclaw/openclaw) `.agents/skills/test-audit/CAMPAIGN.md` (MIT) | eight-step campaign procedure in `references/campaign.md`, wording adapted to OMC |
| `adversarial-qa` skill | mechanism | [oh-my-codex](https://github.com/Yeachan-Heo/oh-my-codex) `plugins/oh-my-codex/skills/ultraqa/SKILL.md` (MIT) | cycle, status lines and report contract of `ultraqa` |
| `adversarial-qa` skill | text | [openclaw](https://github.com/openclaw/openclaw) `.agents/skills/auto-qa/SKILL.md` (MIT) | repair campaign and ledger in `references/campaign.md`, adapted to OMC |
| `prompt-craft` skill | text | [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT; copyright Mario Zechner, Can Bölük and Stencil Labs, Inc.; notice in `NOTICE-qwen-code.md`) `.omp/skills/system-prompts/SKILL.md` and `.omp/skills/tool-prompt-optimization/SKILL.md` | prompt-writing rules of `SKILL.md` adapted from system-prompts; `references/tool-prompts.md` adapted from both; Probe section adapted from tool-prompt-optimization; method of `scripts/tool-prompt-probe.mjs` (its implementation is OMC's own and calls the provider CLIs directly) |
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
| `debate` skill | idea | [claude-octopus](https://github.com/nyldn/claude-octopus) debate-kickoff (MIT) | multi-model debate in rounds over `omc ask`, read-only seats, synthesis without applying the verdict |
| `scripts/debate-tally.mjs` | mechanism | claude-octopus council-verdicts (MIT) | verdict counting, quorum and panel-independence statuses re-expressed in OMC's own code |
| `hook-author` skill | idea | crush | hook authoring and debugging through a gate script on a sample event; own text and probe, no text or code ported |
| `standup` skill | text | [claude-mem](https://github.com/thedotmack/claude-mem) standup (Apache-2.0) | ported `standup.mjs` shared-file room, locking, worktree and PR listing; room location, lock takeover and watch removal differ from the source |
| `video-pipeline` skill | text | [hermes-agent](https://github.com/NousResearch/hermes-agent) `optional-skills/creative/kanban-video-orchestrator` (MIT, Copyright (c) 2025 Nous Research) | role library, intake questions and monitoring text adapted; the tracker, profiles and tool names replaced with `omc team`, its task API and Claude Code tools |
| `api-design` skill | text | cline `sdk/examples/plugins/agents-squad/skills/api-design.md` (Apache-2.0) | seven API review sections, adapted to list violations only |
| `string-review` skill | text | gemini-cli `.gemini/skills/string-reviewer/SKILL.md` (Apache-2.0) | string checklist and result format, adapted to OMC places and GLOSSARY.md |
| `refine` skill and `skills/refine/references/rubrics.json` | text | [claude-octopus](https://github.com/nyldn/claude-octopus) `config/refinement-rubrics.md` (MIT, Copyright (c) 2026 nyldn; licence text in `skills/refine/references/LICENSE-claude-octopus.txt`) | rubric profiles, weights, 0-4 scale, criterion minimum 3 and target 95; PRD categories only, from `commands/prd-score.md` (MIT); its sub-checks are not used |
| `ai-slop-cleaner` branch-delta focus | idea | pstack deslop | cleanup surface defaults to the slop the branch itself introduced |
| `src/features/watch-pr/policy.ts` | mechanism | pstack watch-pr | gate ordering, mergeability-unknown wait, no-checks confirmation window; pure reimplementation |
| `src/features/verification-ledger/ledger.ts` | mechanism | pstack orch ledger | verdict vocabulary, append-only TSV shape, formula-cell guard |
| `scripts/check-omc-playbooks.mjs` | mechanism | pstack check-playbooks | extends/anchor validation for project playbook extensions |
| `scripts/provider/lib/batch-engine.cjs` | mechanism | qwen-code `docs/design/2026-09-23-batch-api-design.md` (Apache-2.0) | ledger states, submit-unknown reconciliation, no-overwrite delivery, digest-pinned submission; no text or code copied |
| `actions-audit` skill | text | [gemini-cli](https://github.com/google-gemini/gemini-cli) `tools/gemini-cli-bot/.gemini/skills/critique/SKILL.md`, Apache-2.0 | 18-point checklist wording carried over; scope and approval contract are OMC's |
| `repo-health` skill | text | [gemini-cli](https://github.com/google-gemini/gemini-cli) `tools/gemini-cli-bot/.gemini/skills/metrics/SKILL.md`, Apache-2.0 | report wording carried over; the collector script is OMC's own |
| `healthcheck` skill | text | openclaw `skills/healthcheck/SKILL.md`, MIT | audit sections and hardening menu wording; OMC check commands replace the original ones |
| `co-change` skill and `skills/co-change/scripts/check.mjs` | text | loom `.claude/skills/loom-change/SKILL.md` (Apache-2.0, Copyright 2026 ClickHouse, Inc.) | companion-file table layout and procedure wording |
| `repo-recap` skill | mechanism | rtk repo-recap (Apache-2.0) | recap sections, action labels and empty-state wording adapted; text rewritten |
| `src/features/repo-recap/collect.ts` | mechanism | rtk repo-recap (Apache-2.0) | size bands, 1000-line and 10-file limits, 50% file-overlap and three-PR cluster rules; pure reimplementation |
| `semantic-grep-install` skill | text | qwen-code `zvec-grep-install` skill (Apache-2.0) | wording adapted to Claude Code: consent question before any install, `claude mcp get` check, connect step only when the zg help lists a Claude Code target |
| `scripts/lib/root-search.mjs` refusal text | text | oh-my-pi `packages/coding-agent/src/prompts/tools/root-search-refused.md` (MIT) | refusal wording of the root search guard (OMC_ROOT_SEARCH_GUARD) |
| `src/tools/debug/adapters.ts` defaults and selection | mechanism | oh-my-pi `dap/defaults.json` and `dap/config.ts` (MIT) | built-in debug adapter defaults and the file-type and attach selection rules, reimplemented in OMC's codebase |
| `moonshot` skill | idea / mechanism | gjc-superkit (idea); speed lens adapted from loopx (Apache-2.0) | four-mode plan wording; the speed lens text is adapted from loopx |
| `skills/perf-diagnosis/references/heap-leak.md` | mechanism | qwen-code `.qwen/skills/memory-leak-debug/SKILL.md` (Apache-2.0) | method adapted; the text is rewritten |
| `scripts/lib/edit-apply.mjs` edit formats | mechanism | oh-my-pi `crates/edit` prompts (hashline and find edit formats, MIT) | hashline and find block operations reimplemented in OMC's codebase |
| Native capability contract and quality modes | idea / mechanism | [pstack](https://github.com/cursor/plugins/tree/c6a1d764ee9eb0308ee099e17c04e566c76128b9/pstack), Lauren Tan, MIT | Design re-expression of capability constraints, comment/prose audit boundaries and stable prose-rule IDs. `docs/pstack-native-capabilities.json` records the exact 0.15.51 source manifest and deferred work; deterministic validation does not establish semantic parity. |
| `skills/media-gen/references/speech.md` | text | letta-code `speech-generation` skill, MIT, Copyright (c) 2024 ElevenLabs (its `LICENSE`) | adapted wording: models, premade voices, delivery cues, errors |
| `skills/media-gen/references/music.md` | text | letta-code `music-generation` skill, MIT, Copyright (c) 2024 ElevenLabs (its `LICENSE`) | adapted wording: prompting, composition plan limits, errors |
| `src/tools/tts/providers/letta.ts` | mechanism | letta-code `speech-generation` skill, MIT, Copyright (c) 2024 ElevenLabs | request fields, output formats, error policy; no text copied |
| `src/tools/media/music.ts` | mechanism | letta-code `music-generation` skill, MIT, Copyright (c) 2024 ElevenLabs | stream route, format query parameter, plan limits; no text copied |
| `scripts/lib/media-letta.mjs` | mechanism | letta-code `video-generation` skill | API routes and fields only; the skill's own text and licence were not used |

## pstack source notice

The native capability contract pins pstack 0.15.51 from `cursor/plugins` at
`c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Its design is re-expressed through
existing OMC workflows, not a second skill registry or scheduler. Source
inventory metadata is not an implementation-completion claim. The source MIT
notice is preserved below for any carried source portions and rule identifiers.

```text
MIT License

Copyright (c) 2026 Lauren Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## letta-code source notice (ElevenLabs)

The `speech-generation` and `music-generation` skills of letta-code are the source of the wording of
`skills/media-gen/references/speech.md` and `music.md`, and of the request fields and the stream route of
`src/tools/tts/providers/letta.ts` and `src/tools/media/music.ts`. The source MIT notice is preserved below.

```text
MIT License

Copyright (c) 2024 ElevenLabs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
