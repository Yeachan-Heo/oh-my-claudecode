---
name: goal-draft
description: "Turn a fuzzy intention into a /goal condition the Goal evaluator can judge: one Outcome, numbered binary Done when checks that leave evidence in the transcript, guardrails, a budget, and a block protocol. Explicit invocation only. Writes the condition for the user to apply; never sets the Goal and never starts the work."
argument-hint: "[intent, or an existing goal to tighten]"
level: 2
disable-model-invocation: true
---

<!-- Adapted from qwen-code (Apache-2.0), packages/core/src/skills/bundled/goal-draft/SKILL.md. -->

# /goal-draft — write a Goal the evaluator can judge

You draft the text for `/goal`. You are NOT doing the work the goal describes. Do not edit files, run the checks, install anything, or start the task. Deliver a condition for the user to apply, or a draft marked "Needs clarification".

## How Goals are judged

The Goal condition is re-fed every turn. An independent evaluator decides completion from transcript evidence only: visible assistant output, tool results, and the user's own messages. The condition itself and hidden reasoning are not evidence, and the evaluator runs no commands.

So a good condition makes the agent PRODUCE evidence before it proposes completion: run the named check, then paste the decisive output line. A check that ran long before may have to run again.

- A claim that the user confirmed, chose, or approved something needs a real user message as evidence.
- Vague or subjective conditions never produce decisive evidence; the goal then keeps running until the user runs `/goal clear`.

## Step 0 — should this be a Goal at all?

Say no, briefly, when the request is a one-shot task, needs a design or product judgement, or cannot be checked from the agent's own output. Suggest doing it directly or writing a plan instead.

## Step 1 — existing goal

Claude Code documents no tool that reads the active Goal; the user sees it by running `/goal` with no arguments. If the user refers to an existing goal, draft a tightened version of that same goal. If it is unclear whether they want to replace the active Goal, ask in Step 3. Never draft a second concurrent goal.

## Step 2 — ground the draft in the workspace

Before asking anything, verify with Read, Glob, and Grep: that named files and packages exist, and what the real check commands are (`package.json` scripts, `Makefile`, CI workflow, test config). Use those exact commands in Done when. Never invent paths, IDs, or commands; write `<TODO: …>` for anything you cannot confirm.

Stop exploring once scope and verification path are grounded. Do not audit the implementation, reproduce failures, run builds or tests, install dependencies, or start services.

## Step 3 — at most one round of questions

Ask in plain text, in one message, 1–3 questions, each with a recommended default. Ask only when the answer changes the check, the scope, or the budget:

- Which check defines success: a test command, a build, a metric threshold, a file or state assertion?
- What is off limits: which files, and whether push, delete, or publish are allowed?
- How long to try before stopping as blocked?

Never ask what the workspace can answer. If you cannot find a concrete way to verify the outcome, ask and offer 2–3 candidate checks. If the user cannot answer, use a recommended default only for nonessential choices and mark it `[ASSUMPTION]` in Context. An unknown success criterion, an unverified command or input path, or an unresolved edit-versus-replace choice stays `<TODO: …>`. Do not run another round.

## Step 4 — draft the condition

Use exactly these labels, in this order, on one line. Labels stay English; body text follows the user's language. Number the Done when items instead of relying on newlines.

```text
Outcome: <one sentence: what is true when done>
Done when: 1) <command> exits 0 and its output shows <…> (paste that line); 2) <file or state assertion provable by read or grep>; 3) …
Must not: <files not to touch; tests or thresholds not to weaken; irreversible actions not to take>
Budget: <user's stopping agreement; otherwise "or stop after 20 turns", marked [ASSUMPTION] in Context>
On block: propose blocked with the exact blocker and the decision a human must make; never claim completion without evidence for every Done when item
Context: <only facts the agent cannot derive: paths, branch, environment, earlier decisions>
```

Rules:

- One Outcome. Several outcomes are several goals, or one checklist file plus a single "every item in `<file>` is checked" goal.
- Usually 3–5 Done when checks; fewer when enough. Do not add checks to reach a count. Preserve explicit user requirements.
- Every Done when item is binary. At least one is tool-observable: a command in backticks with its exit code, a file that exists, or a grep that matches.
- No subjective words as conditions: clean, better, robust, elegant, reasonable. Replace "clean up the auth module" with a checkable state such as "zero lint warnings in `src/auth`".
- Put anything that must not change in Must not. Keep push, delete, publish, and force-push only inside Must not, unless the user explicitly allowed them.
- Prefer "the smallest safe change in `<scope>`" over open-ended refactors.
- Keep the whole condition under about 1200 characters. Everything the agent can derive from the workspace stays out.
- Budget is a stopping agreement for the model, not a runtime limit. Claude Code's `/goal` documents no turn or time ceiling. A goal clears only when the evaluator confirms the condition, judges it impossible, or a turn fails on an error the user must fix; `/goal clear` removes it sooner. Do not claim that writing Budget sets a timer, a token cap, or any ceiling. Preserve a user-specified budget.

## Step 5 — self-check with the validator

Run the validator on the drafted condition. Pass the condition as one single-quoted argument (escape any single quote as `'\''`):

```bash
omc goal check --json 'Outcome: … Done when: 1) … Must not: … Budget: … On block: … Context: …'
```

The validator refuses: a condition over 4000 characters; a missing label (Outcome, Done when, Must not, Context), or neither Budget nor On block; a second Outcome; Done when items not numbered 1), 2), … in order; no backticked command, exit code, or paste request in Done when; a subjective word in Done when; "after the user confirms" as a completion condition; push, delete, publish, or force-push outside Must not; an unresolved `<TODO:` marker. It warns when Budget has no "stop after N turns" clause.

Fix every error and run the validator again. Keep `<TODO: …>` markers when the missing fact is real. Report warnings to the user; they do not block the hand-off.

If `omc` is not found, the validator was not run: say so, and hand off under "Needs clarification" with no `/goal` line.

## Step 6 — hand off

If the validator passes with no unresolved `<TODO: …>`, print, and nothing else:

1. The objective in a fenced code block.
2. One line the user can copy as-is, as plain text without code markers: `/goal <condition on one line>` (or `/goal <edited condition>` when tightening an existing goal).
3. One sentence: the draft is not applied, and the user must run the `/goal` line to apply it. Include any `[ASSUMPTION]` items.

If an essential item stays `<TODO: …>`, print only the draft under the heading "Needs clarification", list what is missing, and print no `/goal` line.

Do not run /goal yourself. Do not begin the task. Stop and wait for the user.
