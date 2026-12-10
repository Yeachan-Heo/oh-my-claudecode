### Visual parity

**You own pixel-exact equivalence. The baseline is the spec. You do not touch
it.** Equivalence is verified by image diff, not by eye.

1. Establish the baseline first, before any migration: a visual regression
   harness that screenshots the current component across its states, plus the
   target when matching two implementations. No baseline, no parity claim. A
   blocking prerequisite, not a follow-up.
2. Anti-shortcut clauses, stated and held: no harness modifications, no
   baseline tampering, no component restructuring to make a diff pass. If the
   baseline looks wrong, stop and ask, do not edit it.
3. Migrate one component at a time. Parallelize through the `team` skill's
   worktree isolation, one owner per component (**Separate Before
   Serializing Shared State** in `principles`). Shared primitives migrate
   first as a blocking phase.
4. Verify each component against its baseline via image diff on the matching
   surface (`/run` or the `qa-tester` agent), and put the verdict through
   `visual-verdict`. A nonzero diff is a fail. Investigate the pixel delta.
   `/loop` per component until the diff is zero.
5. Run **Opening a PR** per component or per safe batch.

**Reply:** components migrated, the diff result for each, the baseline
harness location, what is left.
