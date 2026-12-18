# Triage of a blocker

`omc ultragoal classify-blocker --classification <resolvable|human_blocked> --evidence <text>` records how the blocker that stops the active goal was judged. It needs an active goal (one in progress).

- Default rule: when in doubt the blocker is `resolvable`, and the first move is `omc ultragoal steer --kind add_subgoal` (see [steering.md](steering.md)).
- `resolvable`: the work continues in the next steering or retry.
- `human_blocked`: only a person can clear the blocker, for example a missing credential, an approval or access to a system. The command prints the line to end the turn with, `BLOCKED: <reason>`.

The classification is advisory. No hook refuses a tool call because of it. With `OMC_JEV_STOP_PROGRESS=1` a current `human_blocked` classification releases Stop as an acknowledged exit, and the block counter is not spent. Without that switch Stop blocks as before.

A classification is current only while it is the last goal event in `ledger.jsonl` for the active goal. These events make it stale: `goal_started`, `goal_resumed`, `goal_retried`, `goal_completed`, `goal_failed`, `goal_blocked`, `goal_review_blocked`, `final_review_failed`, `aggregate_completed` and `steering_accepted`. `omc ultragoal status` shows the last classification and whether it is current.
