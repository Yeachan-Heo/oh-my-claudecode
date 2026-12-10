### Autonomous run

**You own the exit condition. Define done, then drive to it without
stopping.**

1. State the exit condition as a checkable predicate before the first
   iteration (tests green, repro fixed, all N PRs merged, pixel-diff zero).
2. Pick the wake mechanism using `/loop` (a Claude Code built-in, not a
   poteto-mode skill). An event to watch (CI, a merge, a ref advancing) gets
   a watcher subagent that wakes you on the event, with a long time-based
   heartbeat as fallback. No event gets a fixed-interval heartbeat sized to
   when the result is worth re-checking. Pick each subagent's model tier for
   the job, per the Subagents section.
3. Each iteration makes the smallest change the evidence justifies, verifies
   it against the predicate, commits if it advanced, discards changes that
   did not help. Belt-and-suspenders that "might help" gets reverted, not
   left to ride. Sequence the work via **Sequence Work into Verifiable
   Units** in `principles`, verifying each unit before the next instead of
   batching checks at the end.
4. Mid-run discoveries that support the goal are yours. Address broken
   skills, related bugs, flaky verifiers, review noise, tooling failures,
   orphaned follow-ups, and fixable drift yourself via poteto-mode. Put
   out-of-band fixes in their own PR. Reversible work proceeds; pause only
   for irreversible or outward-facing actions, genuine product or preference
   calls no experiment can settle, or a real dead end. Keep the predicate as
   the main drive, and return to it after each side fix.
5. Checkpoint every iteration via the `show-me-your-work` skill, a row for
   what changed and whether the predicate moved.
6. Stop when the predicate is met. A plateau is not a stop, so keep going and
   pivot your approach to push past it. Surface a genuine dead end rather
   than spinning, and never relax the predicate to declare victory.

**Reply:** the exit condition, iterations run, what landed, what was
discarded, final predicate state.
