---
name: dream
description: Read-only dreaming pass over recent commits and .omc state that returns advisory proposals only. Manual use.
disable-model-invocation: true
---

# Dream

Look across recent work for what a busy agent would miss, and report it as proposals. Dreaming does not do project work: it does not change code, plans, the task list or the wish list.

## Roles

- **Explorer**: compare options and read adjacent docs for questions that stayed open.
- **Memory consolidator**: find a blocker that keeps coming back and name it once.
- **Refactor applicant**: when one file keeps changing, suggest one refactor instead of more patches.
- **Warning agent**: flag stale plans, duplicated state and drift between docs and code.

## Steps

1. Run `omc dream dry-run --limit 20 --json`. The lane runs only when the user has `OMC_DREAM=1` set; this skill does not set it. If it exits 1 with the off notice, say the lane is off and stop.
2. For each proposal, read the file, plan or wish named in its `evidence` before you judge it. Do not judge from the text alone.
3. Report in this order: refactor warnings, memory consolidation, archive suggestions, exploration proposals, then other warnings. One line per proposal: its id, what you confirmed, and whether you would keep it.
4. End with the decisions the user can make. Name the commands and do not run them: `omc dream submit <id>` keeps a proposal as an idea wish, then `omc dream promote`, `reject` or `defer <id>` decides it. These commands need `OMC_DREAM=1` in the user's environment, and submit, promote, reject and defer also need `OMC_WISHLIST=1`; say so when you name them.
5. If there are no proposals, say so in one line and stop.

## Limits

- Read-only. Do not edit files, plans, the task list or the wish store.
- Advisory: a proposal is not work. Every preview says `execution_allowed: false` and `delivery_spend_allowed: false`.
- Keep the whole report under 15 lines.
