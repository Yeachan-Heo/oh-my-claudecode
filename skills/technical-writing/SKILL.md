---
name: technical-writing
description: "Write or edit documentation, docs, READMEs, RFCs, pull request descriptions or commit messages: outcome first. --unslop for AI prose."
aliases: []
metadata:
  credits:
    layered-writing-standard: pstack
    unslop: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
disable-model-invocation: true
omc-on-demand: true
---

# Technical Writing

Prose that ships — docs, RFCs, readmes, PR descriptions, commit messages —
follows one standard so readers can navigate any of them the same way.

## Unslop mode (`--unslop`)

Use `/oh-my-claudecode:technical-writing <target> --unslop` to edit AI writing patterns while preserving meaning, factual claims, safety rules, the intended tone and source attribution. Read [the stable upstream rule list and scanner limits](references/unslop.md) before editing. Scope the pass to the caller's text, not unrelated files. Apply the standard below as well as the numbered rules; code, URLs and literal quoted examples are not prose to rewrite.

For candidate phrase matches, run the read-only, stdlib-only checker from the OMC product root, using an explicit text path or `-` for stdin.

```sh
node scripts/quality-audit.mjs --unslop article.md
node scripts/quality-audit.mjs --help
```

For an installed plugin, resolve the checker at `../../scripts/quality-audit.mjs` relative to this skill directory and pass the audited text's explicit path. No pstack installation, external model, new agent or network request is needed. This mode is loaded instructions plus a local checker, not a scheduler.

The JSON emits stable upstream numeric `ruleId` values and 1-based line/column locations for a narrow phrase subset. Exit 0 means no candidates in that subset, 1 means candidates need human review, and 2 means invalid input/invocation. A match is not a semantic error, and zero matches is not a complete writing audit; `semanticAuditComplete` is always false. The checker never edits. Inspect each candidate, apply meaning-preserving edits only in scope, then have a separate reviewer compare meaning/tone and review the remaining non-mechanical rules. Report changed files, rule IDs addressed, verification and unsupported cases. Never claim the scanner judged metaphor, voice, relevance or factual correctness.

## The standard

1. **Outcome first.** The first sentence says what changed for whom and what
   the reader can now do. Context comes after the reader knows why they
   care.
2. **One meaning, one home.** Each fact lives in exactly one place; every
   other mention links there. Duplicated facts rot at different speeds.
3. **Checkable statements.** Prefer a statement the reader can verify with a
   command or a glance over an adjective. "Builds in ~40s" beats "fast".
4. **Layered structure.** Summary, then detail, then edge cases — each layer
   readable alone, each deeper layer skippable.
5. **No filler.** No restating the obvious, no throat-clearing, no AI tells
   (use this skill's native `--unslop` mode).

## Cut every word that does no work

- If the sentence survives without a word, the word goes. "In order to" is
  "to".
- Use the short, everyday word: "use", not "utilize".
- Write the real symbol, file, flag, or command name, not a synonym or a
  description of it.
- Don't invent jargon. Use the words a developer would say out loud; say
  what a named pattern means the first time.
- When a rule makes a sentence worse, fix the sentence another way or leave
  it alone.

## Pick the mode first (Diátaxis)

One document, one mode. Don't mix modes; split and link instead.

- **Tutorial: learning by doing.** Say what the learner will build. Every
  step produces a visible result, and you say what they should see.
  Explanation gets one clause and a link.
- **How-to: steps to a goal.** Solve the reader's problem. Assume
  competence. Action only. Allow forks. Name the guide by the task.
- **Reference: facts for lookup.** Only describe. Be dry, complete, and
  sure. Mirror the structure of the thing described.
- **Explanation: understanding and why.** One bounded topic. Give context:
  design decisions, history, constraints, alternatives. Opinion is allowed
  here and nowhere else.

## Write sentences to the reader

- Talk to the reader as "you", in the present tense. Say who does what;
  passive only when the actor is unknown or beside the point.
- Write instructions as commands. Put the condition before the instruction
  and the common case first.
- Vary sentence lengths: split the sentence that carries two thoughts, keep
  the long one that carries one. Have a view in explanation; keep reference
  dry.
- Keep "only" and "not" next to the word they change. Break up long noun
  strings. Make every "it", "they", and "this" point at one obvious thing.
- Keep "the" and "a". Give each word one meaning, and pick one word per
  action.
- Use periods, not semicolons or em dashes. No slashes and no "(s)".
- Never "simply", "easy", or "quickly" in a procedure. Skip idioms and
  metaphors.
- Headings carry the point, in sentence case. One h1 per page, no skipped
  levels.

## Per surface

- **Commit message**: subject says what changed in one line ≤72 chars; body
  says why, and the constraint that made the change necessary.
- **PR description**: claim, evidence (before/after), reversibility — the
  `pr` skill (load it through `skill-router`) owns the full template.
- **README**: what it is, who it is for, the shortest working example, then
  everything else.
- **RFC/design doc**: problem, constraints, options considered with why the
  losers lost (load `architect` through `skill-router`), decision, migration.

## Rules

- Write clean as you draft; a cleanup pass after drafting does not remove
  these patterns.
- Every claim carries its evidence or its label in the same sentence.
- Delete more than you add; the reader's time is the budget
  (`principles` skill via `skill-router`, Minimize reader load).
