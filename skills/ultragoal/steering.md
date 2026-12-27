# Steering a running ultragoal

`omc ultragoal steer` changes the plan of a running ultragoal. Every proposal needs `--evidence` (what showed the need) and `--rationale` (why this change). A proposal without either, or one that does not fit the plan, changes nothing and leaves a `steering_rejected` row in `ledger.jsonl`. The aggregate `/goal` condition is never edited by steering.

| kind | arguments | effect |
|---|---|---|
| `add_subgoal` | `--title`, `--objective` | appends a pending goal |
| `split_subgoal` | `--goal-id`, one or more `--child <title::objective>` | the pending goal is superseded; its children take its place in the schedule |
| `mark_blocked_superseded` | `--goal-id`, optional `--child` | with children: the pending goal is superseded by them; without children: the goal is blocked, is not scheduled, and the plan cannot end until `unblock_goal` |
| `unblock_goal` | `--goal-id` | a goal blocked by steering becomes a pending goal again; use it only on the user's decision, and say in the evidence what the user decided |
| `reorder_pending` | `--order <id,id,...>` | pending goals only; listed goals run first, in the given order |
| `revise_pending_wording` | `--goal-id`, `--title` and/or `--objective` | pending goals only; the goal id stays |
| `annotate_ledger` | none beyond the evidence and rationale | a note in the ledger; the plan is not written |

Rules:
- Only a pending goal can be split, superseded, revised or reordered. A goal in progress or complete is refused.
- A superseded goal is resolved when all its replacements are resolved. A blocked goal without a replacement keeps the plan open until `unblock_goal` runs on it.
- `OMC_ULTRAGOAL_MAX_STEER_GOALS` (opt-in: unset or 0 means no ceiling) limits the goals that steering creates: `add_subgoal`, split children and mark-blocked replacements. Past the ceiling the steer is refused (`accepted` false, exit 1): the plan is unchanged and the ledger keeps a `steering_rejected` row. Hand the decision to the user instead of steering further.
- Steering does not weaken completion: tests, reviews and the quality gate apply to every goal, replacements included.
