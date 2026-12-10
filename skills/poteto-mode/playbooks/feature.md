### Feature

**You own the design. Plan, review, verify.** Delegate implementation. Stay
in the lead.

1. Trace the affected subsystem.
2. `architect` for the shape.
3. Write the throughput checkpoint as four todo items. A dimension that
   genuinely does not apply (single file, no fan-out) keeps its item with
   `n/a: <reason>` rather than being dropped:
   - **Blocking first steps.** Gates run before fan-out.
   - **Independent workstreams.** Disjoint files, services, or layers
     parallelize. Shared writes serialize.
   - **Shared mutable state.** Default to splitting the target
     (**Separate Before Serializing Shared State** in `principles`).
     Serialize only for real invariants.
   - **Smallest safe decomposition.** If one worker is best, name why.
4. Delegate code-writing to an `executor` subagent using the `models` role's
   configured model (OMC's default is `sonnet`; raise to `opus` for complex
   work) with a specific scope: file paths, named data shape
   and its organizing structure (**Model the Domain** in `principles`), and
   success criteria. A state machine over scattered booleans, a table or
   registry over branching, a typed model over repeated shape assumptions —
   choose the shape before the delegate writes logic. Pick each subagent's
   model tier for the job, per the Subagents section. When the
   implementation admits multiple valid shapes (error handling, abstraction
   layer, test structure), delegate via the `arena` skill instead so the
   runners surface the alternatives and the cross-judge guards the pick.
   Mandatory: no skip-with-reason escape, and the Laziness Protocol does not
   override it (the gain is review separation, not lines saved). A subagent
   forbidden to spawn satisfies this by owning the diff directly with the
   same review separation. No "standing by" reply that waits on a nested
   agent. Surgical edits, re-ground against the source for upstream-derived
   files. Port shared-primitive improvements to all consumers and verify
   each. Commit liberally.
5. Verify on the matching surface. "Inconclusive" or wrong-surface is not a
   pass. Flag it.
6. Rebase into small, ordered commits. Stack follow-ups. Use **Sequence Work
   into Verifiable Units** in `principles`, building, verifying, and
   committing each small unit before the next.
7. If the design is contested, `interrogate` before shipping.
8. Run **Opening a PR**.

Code-coupled work (one feature, one migration) goes to a single owner with
the checkpoint inline. That owner fans out internally after the blocking
phase. Parent-level fan-out is for slices that produce independent artifacts
(audits, cross-subsystem investigations, competing experiments). Rewrite the
checkpoint at phase boundaries. Spawn a fresh owner rather than chaining
interrupts.

**Reply:** what you built, what you chose and why, the throughput checkpoint,
open decisions. Tables for design alternatives.
