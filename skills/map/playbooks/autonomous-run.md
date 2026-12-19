# Autonomous run

Native owner: [ralph](../../ralph/SKILL.md). This is a continuation recipe, not a new controller. Selecting it does not start Ralph, a loop, a watcher, a heartbeat, or unattended execution.

## Procedure

1. State a checkable exit predicate before work begins. Examples include the original repro passing with regression checks, or a fixed visual comparison reaching zero difference. Name allowed scope, time and cost limits, and external actions separately. Do not treat a planning request as an execution grant.
2. If the user explicitly authorizes persistence, use the existing native Ralph mode as the sole continuation authority. If another native controller already owns this run, preserve it or stop for conflict resolution. Never add a second scheduler, stop hook, state file, wake service, or recurring command. Without authorization, return the bounded plan and stop.
3. Each authorized iteration makes the smallest change supported by evidence, then checks the predicate. Keep advances and discard the attempt's own unproven edits. Check each unit before starting the next. Commit or publish only if those operations were separately authorized.
4. Record every iteration through [show-me-your-work](../../show-me-your-work/SKILL.md). Name the change, command and artifact, result, and whether the predicate advanced. Use native state and trails so interruption can be resumed through [session pickup](session-pickup.md).
5. Handle discoveries inside the approved goal through the canonical [plan](../../plan/SKILL.md), [execute](../../execute/SKILL.md), [review](../../review/SKILL.md), and [verify](../../verify/SKILL.md) boundaries. A related bug, tool failure, or flaky check does not silently expand scope. Propose out-of-scope repair separately rather than weakening the gate.
6. Pivot on a plateau instead of claiming success or relaxing the predicate. A genuine dead end, budget exhaustion, unavailable required tool, revoked permission, or human stop is a stop condition and is reported honestly.
7. On a stop, reach a safe atomic boundary, propagate the stop to owned workers, and preserve native resumable evidence. Use [pause safely](pause-safely.md) when pausing is explicitly requested. A request to continue is not a request to pause.
8. End only when the predicate is proved or a stated stop condition applies. Use separate review and verification. An author cannot countersign its own approval.

## Availability and boundaries

The source's IDE loop and event-wake mechanism are not added or emulated. Native Ralph owns lifecycle, limits, cancellation, and state only after explicit mode authorization. Missing event notifications are disclosed rather than replaced with an unauthorized polling service. No paid API or new autonomy follows from selection.

Return the predicate, iterations actually run, kept and discarded work, final proof or stop reason, and trail paths. Do not imply commits or merges occurred without their receipts.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/autonomous-run.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
