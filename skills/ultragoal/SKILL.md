---
name: ultragoal
description: Durable multi-goal workflow that persists plan/ledger artifacts under .omc/ultragoal and prints Claude /goal handoff text for the active session
argument-hint: "<brief or subcommand>"
level: 3
---

<Purpose>
Ultragoal breaks a brief into an ordered set of goals, records start/checkpoint/blocker/failure events in a durable append-only ledger, and tells the active Claude agent how to drive the Claude Code `/goal` slash command alongside the plan. It does not — and cannot — mutate Claude `/goal` state from the shell; it persists durable repo state and prints a model-facing handoff that the active agent must act on in-session.
</Purpose>

<Use_When>
- The user wants a durable, repo-native way to track an ultragoal across multiple Claude sessions or worktrees
- The work is large enough to warrant multiple ordered "stories" with attempt counts and per-story evidence
- The user wants the final completion gated behind ai-slop-cleaner + verification + final review
- The user wants the active Claude `/goal` directive coordinated with the ledger so that a session restart does not lose progress
</Use_When>

<Do_Not_Use_When>
- The task is a single small change — use direct delegation instead
- The user wants the assistant to literally invoke `/goal` itself from the shell — that is not possible; `omc ultragoal` only writes artifacts and prints handoff text
- The user wants a planning-only artifact with no execution loop — use `plan` instead
</Do_Not_Use_When>

<Why_This_Exists>
Claude Code `/goal` is a session-scoped Stop hook: it blocks the session from stopping until a condition holds, and auto-clears on success. That is a great single-session execution primitive, but it loses state across sessions and does not by itself enforce a final review gate. `omc ultragoal` adds a durable plan, ledger, and gating layer so a long multi-step initiative can survive session restarts, fresh worktrees, and review iterations while using Claude `/goal`.
</Why_This_Exists>

<How_To_Use>

On plugin-only installs where `omc` is not on `PATH`, replace the `omc` prefix in
the commands below and in generated handoffs with `oh-my-claudecode.js`, or use
`node <plugin-root>/bin/oh-my-claudecode.js`.

1. Create a plan from a brief:
   ```
   omc ultragoal create-goals --brief-file plan.md
   ```
   Or with explicit stories:
   ```
   omc ultragoal create-goals --brief "ship the migration" \
     --goal "Schema::Add new columns" \
     --goal "Backfill::Backfill rows in batches" \
     --goal "Cutover::Drop old columns and switch reads"
   ```
   The default mode is `aggregate` (one Claude `/goal` covers the run).
   Pass `--claude-goal-mode per-story` if you want each story to have its own `/goal`.

   **Multi-repo workspaces / parallel sessions:** when several Claude sessions
   in the same workspace need to run `/ultragoal` concurrently, pass either
   `--plan-id <stable-id>` or `--auto-plan-id` so the plan is written to
   `.omc/ultragoal/plans/{planId}/` instead of the shared single-plan path.
   Without that flag, two sessions creating goals would clobber each other.
   `--auto-plan-id` derives `{epochMs}-{slug}` from the brief title. Then thread
   the same `--plan-id <id>` through every subsequent subcommand in that session.
   Use `omc ultragoal list-plans` to enumerate available planIds when needed.

2. Start (or resume) the next story:
   ```
   omc ultragoal complete-goals [<goal-id>]
   ```
   With no goal id, this preserves the default behavior of resuming the active story or starting the first pending story. With a goal id, OMC targets exactly that named eligible story (a pending story may be started out of order); it never falls through to another story. An active different story, unknown id, completed or review-blocked story, or failed story without `--retry-failed` is rejected without state mutation. An in-progress named story is resumed without changing its attempt. This prints a model-facing handoff. The active Claude agent must read it and:
   - Set the native Claude `/goal` for this session — in standalone Claude Code neither the
     shell nor the agent can do it, so ask the user to type `/goal <aggregate objective>` and
     wait. `--claude-goal-json` (below) reconciles the ledger only and does not satisfy the
     PreToolUse `/goal` guard, which blocks tool calls until it observes an active `/goal`.
   - Work the story.
   - When the story is complete (and for the final story, after the full quality gate), share back a snapshot of the active `/goal` state and call `checkpoint`.

3. Checkpoint a story:
   ```
   omc ultragoal checkpoint --goal-id G001-... --status complete \
     --evidence "tests/files/PR evidence" \
     --claude-goal-json '{"goal":{"objective":"...","status":"active"}}'
   ```
   For the final story, run `ai-slop-cleaner`, rerun verification, then run
   the code-reviewer agent (`recommendation`) and the architect agent
   (`architectStatus`), and pass `--quality-gate-json` containing
   `aiSlopCleaner`, `verification`, and `codeReview` evidence (all clean). Optional lanes: [validation-lanes.md](validation-lanes.md).

4. If the final review is not clean, do NOT mark complete. Record blockers:
   ```
   omc ultragoal record-review-blockers --goal-id G00X-... \
     --title "Resolve final code-review blockers" \
     --objective "Fix the listed review findings and rerun final gates" \
     --evidence "<the review findings>" \
     --claude-goal-json '{"goal":{"objective":"...","status":"active"}}'
   ```
   This appends a new blocker story and keeps the Claude `/goal` active.

   From round 2 (after the first `final_review_failed` event), the final review gets the prior findings with their disposition: each finding from the `evidence` of the earlier `final_review_failed` events in the plan's `ledger.jsonl`, marked resolved, still open, or dropped. Give the reviewer the delta as `git diff <base> HEAD`. `<base>` is `boundTo.head` of the latest `final_review_failed` event when that event carries it; otherwise it is the last commit whose committer time is at or before that event's `ts` (`git rev-list -1 --before=<ts> HEAD`). Only a finding that cites a criterion or evidence blocks the round; a finding without one is a non-blocking caveat. When the review-blocker cap `OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS` is reached, the refused round is still recorded as a `final_review_failed` row with `"capped":true`, and the goal stays in progress. Do not record another round: hand the remaining blockers to the user and end the goal with `omc ultragoal checkpoint --goal-id <id> --status failed --evidence <remaining blockers>`; with `OMC_JEV_STOP_PROGRESS=1` the Stop hook releases the turn on that refusal; without it Stop keeps blocking.

5. Inspect state at any time:
   ```
   omc ultragoal status
   ```
   Once every story is resolved, the output ends with the line `ultragoal: DONE (all stories resolved)`. The aggregate `/goal` condition of new plans names that line as its completion proof.

6. When a blocker stops the active goal, steer before you stop. Start with `omc ultragoal steer --kind add_subgoal --title <title> --objective <text> --evidence <text> --rationale <text>`: a blocker is `resolvable` unless only the user can clear it. Other kinds (split, reorder, revise, mark-blocked, unblock on the user's decision) and the steering ceiling are in [steering.md](steering.md). The blocked goal stays in progress until it is released: run `omc ultragoal checkpoint --goal-id <id> --status failed --evidence <text>`, then `omc ultragoal complete-goals <new-goal-id>` to start the new subgoal; retry the failed goal later with `--retry-failed`. A `human_blocked` blocker is classified first and does not go through `add_subgoal`.

   Record the triage with `omc ultragoal classify-blocker --classification <resolvable|human_blocked> --evidence <text>`. `human_blocked` means only the user can clear the blocker. The classification is advisory and stays current until the next goal event; details are in [triage.md](triage.md).

</How_To_Use>

## Iron Law

```text
NO STORY COMPLETE WITHOUT CHECKPOINT EVIDENCE; THE FINAL STORY ALSO NEEDS A CLEAN FINAL GATE
```

## Rationalization table

| Excuse | Reality |
|--------|---------|
| "The story works, so I can mark it complete now" | A story completes only through `checkpoint` with evidence. |
| "The final review had only minor notes" | A finding without a criterion or evidence is a caveat. A finding that cites one blocks the round: record it with `record-review-blockers`. |
| "The /goal snapshot is obvious, I can skip it" | The checkpoint carries the `--claude-goal-json` snapshot, which OMC checks for consistency. |
| "I can start another story while this one is blocked" | Only one story is active. Resume or finish it before starting another. |
| "The ledger does not matter, I know what is done" | The ledger is the durable state across sessions. Record every event. |

<Important_Limitations>
- The shell cannot invoke or mutate Claude Code `/goal` state. `omc ultragoal` only persists durable artifacts and prints instructions that the active Claude agent reads and acts on in-session.
- Snapshots passed via `--claude-goal-json` are model-supplied proof of the active `/goal` state; OMC validates them for textual consistency with the plan's expected objective and ledger event, but it cannot independently observe Claude `/goal` state. They do not satisfy the PreToolUse `/goal` guard, which requires an actual active `/goal` — a host-injected snapshot or the native `/goal` the user set in-session.
- If the Claude `/goal` slash command is renamed or restructured, only the handoff wording needs to change; the reconciliation logic is name-agnostic.
</Important_Limitations>

## Parallel session caveats

- **Multi-repo workspace anchor:** drop a `.omc-workspace` marker at the parent directory so multiple sessions across sub-repos share one `.omc/`. Resolution order: `OMC_STATE_DIR > .omc-workspace > git > cwd`. See `docs/REFERENCE.md`.
- **Session id source:** OMC_SESSION_ID env var wins in CLI contexts; hook payload data.session_id wins in hook contexts. In CLI, OMC_SESSION_ID else CLAUDE_CODE_SESSION_ID; without either, `plan_id` is not recorded: pass `--plan-id`.
- **Plan id (when applicable):** Two runs in the same workspace will conflict on shared plan artifacts. Use distinct session IDs (the hook payload session_id is already isolated per Claude Code session), or pass `--plan-id` to keep parallel ultragoal runs on separate ledgers.
- **Parallel verdict:** supported (each session writes its own session-scoped state)

## Terminal State

```text
This phase is complete ONLY when `omc ultragoal status` ends with `ultragoal: DONE (all stories resolved)`, or when the review-blocker cap `OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS` is reached and the remaining blockers are handed to the user.
After DONE, invoke `verify` to check the aggregate `/goal` condition against current evidence before reporting completion. After a cap hand-off, report the remaining blockers and stop.
```
