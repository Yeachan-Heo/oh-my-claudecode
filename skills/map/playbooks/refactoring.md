# Refactoring

Native owner: [execute](../../execute/SKILL.md). Change structure while preserving observable behavior. Selection authorizes no edits, commits, or mode transition.

## Procedure

1. Trace the subsystem and pin its current behavior before moving structure. Use a characterization test, snapshot, recorded replay, or equivalence script. Compilation and lint alone do not pin behavior. If coverage is absent, create the behavior pin first under the granted implementation scope.
2. Name the missing structure and the target modules, types, and call graph. Keep clear local code as it is. The new shape must remove branches, invalid states, or reader effort rather than add indirection.
3. For a change across a function boundary, use [architect](../../architect/SKILL.md). Use [plan](../../plan/SKILL.md) for ordering. Large cross-cutting redesigns: design the procedure and save it as a project skill in `.claude/skills/`. A missing feature or discovered bug becomes a separate task through [feature](feature.md) or [bug fix](bug-fix.md).
4. Remove dead code, one-caller wrappers, redundant internal validation, and orphan references before adding the new shape. Keep boundary validation. Revert speculative cleanup that does not help reach the named target.
5. Make small behavior-preserving moves through the native executor, with exact names, files, and the contract to hold. Keep the behavior pin green after each move. Migrate every caller and delete the old API in the same change. Do not leave compatibility shims or parallel legacy paths unless the operator's contract explicitly requires compatibility.
6. Check actual filenames and every rename use, including strings, prose, and back-references. Shared helpers require all consumers to be checked.
7. Use separate [review](../../review/SKILL.md) and [verify](../../verify/SKILL.md) passes. Prove equivalence against real outputs or a matching-interface smoke run, not a compiler result. For larger moves, compare the pinned old outputs with the new ones.
8. Keep the change only if reader effort falls somewhere concrete. Name the removed branches, wrappers, or states. If authorized to publish, order subtraction before reshape and follow [opening a PR](opening-a-pr.md).

## Availability and boundaries

Use native executors and existing verification commands. Missing replay artifacts or interface controls are disclosed gaps. Do not install tooling, start persistence, change permissions, or broaden the task to a behavioral change.

Return the structural change, the pinned contract, equivalence evidence, reduced reader effort, and what was kept or reverted. State that no new behavior was intended.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/refactoring.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
