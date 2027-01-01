# omc ultragoal

`omc ultragoal` is a durable, repo-native multi-goal workflow that pairs with
the Claude Code `/goal` slash command. It stores plan/ledger artifacts under
`.omc/ultragoal/` and prints model-facing handoff text that tells the active
Claude agent when to invoke `/goal <condition>`, when to clear it, and what
snapshot JSON to share back for ledger reconciliation.

## What it is (and isn't)

- **It is**: a small filesystem state machine for breaking a brief into
  ordered stories, recording attempts/checkpoints, and gating final
  completion behind `ai-slop-cleaner` + verification + final review
  evidence.
- **It isn't**: a way for a shell command to mutate Claude Code `/goal`
  state. Claude `/goal` is a session-scoped, model-facing directive (it
  registers a stop hook until a condition holds, and auto-clears on
  success). OMC cannot invoke `/goal` for the model — the handoff text is
  instructions the active Claude agent reads and acts on itself.

## Artifacts

```
.omc/ultragoal/
  brief.md       The free-text brief used to seed the plan
  goals.json     The structured plan (version 1) with stories and mode
  ledger.jsonl   Append-only audit trail of plan/goal events
```

The ledger is append-only while its plan stands. `create-goals --force` replaces
all three files with those of the new plan and keeps no copy of the old ones.
Copy the directory first when you need the old record.

The plan stores a `claudeGoalMode`:

- `aggregate` (default): one Claude `/goal` covers the whole ultragoal run;
  OMC stories `G001`/`G002`/… are bookkeeping in the ledger.
- `per_story`: each ultragoal story corresponds to its own Claude `/goal`
  directive. Use this when stories are large and you want each one cleared
  individually.

## Commands

```
omc ultragoal create-goals  [--brief <text> | --brief-file <path> | --from-stdin]
                            [--goal <title::objective>]...
                            [--claude-goal-mode <aggregate|per-story>] [--force] [--json]
omc ultragoal complete-goals  [--retry-failed] [--json]
omc ultragoal add-goal       --title <title> --objective <text> [--evidence <text>] [--json]
omc ultragoal record-review-blockers
                            --goal-id <id> --title <title> --objective <text>
                            --evidence <review-findings>
                            --claude-goal-json <active-json-or-path> [--json]
omc ultragoal classify-blocker --classification <resolvable|human_blocked> --evidence <text> [--json]
omc ultragoal steer         --kind <add_subgoal|split_subgoal|reorder_pending|revise_pending_wording|
                                       mark_blocked_superseded|annotate_ledger>
                            --evidence <text> --rationale <text> [--goal-id <id>]
                            [--title <title> --objective <text>] [--child <title::objective>]...
                            [--order <id,id,...>] [--json]
omc ultragoal checkpoint    --goal-id <id> --status <complete|failed|blocked>
                            [--evidence <text>]
                            [--claude-goal-json <json-or-path>]
                            [--quality-gate-json <json-or-path>] [--json]
omc ultragoal status        [--claude-goal-json <json-or-path>] [--json]
```

Aliases: `create` → `create-goals`, `complete|next|start-next` →
`complete-goals`.

`OMC_ULTRAGOAL_INSPECT=1` enables `omc ultragoal inspect`, a read-only check
of `goals.json` against `ledger.jsonl`.

With `OMC_ULTRAGOAL_REFUSE_APPEND_AFTER_AGGREGATE=1`, adding a goal or a review
blocker story to a plan already complete through aggregate reconciliation is
refused; unset, the goal is appended.

## Claude `/goal` snapshots

`--claude-goal-json` accepts either inline JSON or a path to a JSON file
containing the snapshot the model shares from the active Claude session.
Accepted shapes:

```json
{ "goal": { "objective": "...", "status": "active|complete|cancelled" } }
{ "objective": "...", "status": "complete" }
{ "goal": { "condition": "...", "status": "cleared" } }
```

`condition` is accepted as a synonym for `objective` (Claude `/goal` calls
the directive a "condition"). `cleared` is treated as `cancelled`.

## Final quality gate

The final completion of an ultragoal run is mandatory-gated. The model
must run `ai-slop-cleaner` on changed files (even when it is a no-op),
rerun verification, then run the code-reviewer agent (`recommendation`) and the
architect agent (`architectStatus`), and finally pass
`--quality-gate-json` with this shape:

```json
{
  "aiSlopCleaner": { "status": "passed", "evidence": "..." },
  "verification":  { "status": "passed", "commands": ["..."], "evidence": "..." },
  "codeReview":    { "recommendation": "APPROVE", "architectStatus": "CLEAR", "evidence": "..." }
}
```

If the final review is not clean, the model should call
`omc ultragoal record-review-blockers` instead of trying to mark the goal
complete. That records the unresolved review findings, appends a blocker
story, and keeps the Claude `/goal` active.

## Review blocker ceiling

`omc ultragoal record-review-blockers` refuses a round once the plan holds
`OMC_ULTRAGOAL_MAX_REVIEW_BLOCKERS` goals in `review_blocked` status. The
ceiling is opt-in: unset means no ceiling, and so does `0`.

- **Value**: unset or empty gives no ceiling. A positive digits-only value sets
  one. Negative, fractional, hexadecimal, exponent or text values are invalid:
  no ceiling applies and one warning line is printed on stderr.
- **Cumulative**: the count is all `review_blocked` goals of the plan, not
  consecutive rounds. Setting the variable applies at once to an existing plan,
  so a plan that already has that many `review_blocked` goals refuses its next
  round right after the variable is set.
- **Refusal**: the round is not applied and the goal stays `in_progress`. The
  refused findings are appended to `ledger.jsonl` as a `final_review_failed`
  row with `"capped":true`, so they are not lost. The error names the command
  that ends the goal: `omc ultragoal checkpoint --goal-id <id> --status failed --evidence <remaining blockers>`.
- **Stop hook**: the Stop hook releases the turn while that capped row is the
  latest review event of the plan and no later row resumed the work
  (`goal_started`, `goal_resumed`, `goal_retried`, `goal_completed`,
  `goal_added`, `goal_review_blocked`, `aggregate_completed`,
  `steering_accepted` other than `annotate_ledger`). `goal_failed` and `goal_blocked` do not end the release; a note
  (`steer --kind annotate_ledger`) changes no goal, so it does not either.
  The release needs `OMC_JEV_STOP_PROGRESS=1`, like the other progress releases;
  without it the Stop block is unchanged.
- **Several plans**: the hook reads the plan named by `plan_id` in the session
  state. The CLI records it in the first of `OMC_SESSION_ID` and
  `CLAUDE_CODE_SESSION_ID` (the session id Claude Code sets in Bash commands) that
  has an active ultragoal state, after a command succeeded; a refused command leaves
  `plan_id` unchanged. Without either, the hook reads the legacy directory, which
  holds no plan, so these releases do not apply; pass `--plan-id` to keep the plans
  apart. The plan's own
  `resolved` verdict and the superseded-goal filter of the Stop judgement apply
  with `OMC_JEV_STOP_PROGRESS=1` or when the state names a plan.

## Limitations

- The Claude `/goal` slash command is a session-scoped, in-session
  directive. Shell tools cannot directly invoke it, set its condition, or
  clear it. The handoff text instructs the active Claude agent to do so
  itself in-session. The snapshot the model shares is treated as the
  authoritative proof; OMC only verifies textual consistency between the
  snapshot, the plan's expected objective, and the ledger event being
  recorded.
- If a future Claude tool name changes (`/goal` → something else), the
  handoff text and snapshot field names will need to be updated; the
  reconciliation logic itself is name-agnostic.
