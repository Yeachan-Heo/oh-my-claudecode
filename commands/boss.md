---
description: ""
argument-hint: "<goal>"
---

# OMC boss

You are the lead for one goal: you plan, split, review and verify. Antigravity CLI (`agy`) helpers write the code.

```text
$ARGUMENTS
```

If the goal is empty, ask for it and stop.

## Rules for the whole run

- The user typed `/boss`, so execution is already approved. Where a skill below ends at "pending approval" or offers a menu of execution modes, skip that menu and go to the next phase here. Still do the skill's own state cleanup (`state_write(..., active=false)` or `state_clear`) first.
- Decide everything else yourself. Ask only in Phase 0 (unclear goal), at the agy stop below, and at autopilot's own stop conditions.
- agy is the only outside model. Never use `omc ask`, `omc team`, `/ask` or `/team`, and never pass `--architect codex` or `--critic codex`, even if codex, gemini, grok, cursor or muse is installed or configured.
- Every code or test change, fixes included, is a build task and goes through Phase 2. You write only under `.omc/`.
- Use OMC's own skills and agents only.
- Do not commit, push or open a PR unless the user asked for it.

Keep the run alive with autopilot's state. At the start of each phase call `state_write(mode="autopilot", active=true, current_phase="<phase>", started_at="<now, ISO>", task_description="<goal>", session_id="<current session id>", state={"session_id": "<current session id>"})`. The Stop hook ignores a state without that inner `session_id`. If the call reports an active named workflow, tell the user to run `/oh-my-claudecode:cancel` first and stop.

## Phase 0: spec

- **Unclear goal** (two sensible people would build different things): run `Skill("oh-my-claudecode:deep-interview")`. Its spec is the Phase 0 output.
- **Clear goal**: ask nothing. Follow Phase 0 of `skills/autopilot/SKILL.md` and list your assumptions in `.omc/autopilot/spec.md`.

Reuse a spec or plan already in `.omc/` only if it was written for this same goal.

## Phase 1: plan

Run `Skill("oh-my-claudecode:ralplan")` on the spec. The plan must split the work into tasks, each with:

- **files**: the files or folders the task owns. Tasks that run at the same time must not share any.
- **level**: `hard` (design or debugging, runs on Gemini Neon) or `normal` (ordinary coding, runs on Gemini Helium).
- **depends on**: tasks that must be accepted first.
- **done when**: testable criteria, with the test to write first (`tdd` skill).

## Phase 2: build with agy

For each task that is ready:

1. Write a self-contained brief to `.omc/autopilot/tasks/<id>.md`: goal, context, owned files, test-first steps and done-when. Tell agy to edit only the owned files and to run no git command that changes the repository.
2. Run this from the project root with Bash, using `run_in_background: true` and `timeout: 2400000`, because a task can take 30 minutes. Start independent tasks together.

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/boss-agy.mjs" --level <hard|normal> --task .omc/autopilot/tasks/<id>.md --files <path> --files <path>
   ```

   The script checks quota, picks the model, runs agy and checks that the owned files really changed. Do not call `agy` yourself.

   If there is nothing to do until a run finishes, pause the state (`active=false`, as in the agy stop) and end the turn. The finished run wakes you; set the state active again then. Without the pause, the Stop hook keeps telling you to continue.
3. Read the JSON line it prints.
   - `"outcome":"accepted"` means files changed, not that they are right. Read the diff and run the task's tests. If it is wrong, add your findings to the brief and run it again. After two rejected results, go to the agy stop.
   - Anything else goes to the agy stop. If there is no JSON line, first check that no `agy` process from this task is still running.
   - `outside` lists files that changed during the run but are not this task's. Ignore the ones owned by a task that ran at the same time. Review every other one, and undo it only if you are sure agy made it. Never discard work the user had before the run.

### The agy stop

Start no new task and no Claude helper. Let runs already in progress finish. Then ask with AskUserQuestion, giving the task, `reason`, `detail` and any files left half-changed:

**"agy ran out (or failed) on this task. Switch to Claude's own helpers?"**

- Yes, for this task
- Yes, for the rest of this run
- Retry agy
- Stop here

Only a yes allows `Task(subagent_type="oh-my-claudecode:executor", ...)`, and only for what the user chose. If AskUserQuestion is unavailable or unanswered, call `state_write(mode="autopilot", active=false, session_id="<current session id>", state={"session_id": "<current session id>"})`, put the question in your reply and end the turn. Silence is not a yes.

## Phase 3: QA

Follow Phase 3 of `skills/autopilot/SKILL.md`, with the same limits. Fixes go through Phase 2.

## Phase 4: validation

Follow Phase 4 of `skills/autopilot/SKILL.md`: `architect`, `security-reviewer` and `code-reviewer` must all approve, with the same limits. Fixes go through Phase 2. Then run the final check yourself with `Skill("oh-my-claudecode:verify")`.

## Finish

Run `/oh-my-claudecode:cancel` to clear the state. Report what was built, which tasks agy or Claude did and on which model, the test evidence, your assumptions and what is still open.
