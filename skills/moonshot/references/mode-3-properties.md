# Mode 3: properties

Goal: turn past bug classes into property tests that would have caught them.

1. Collect the failure classes from history. Search fix commits with `git log --oneline -i --grep=fix` and group them by class: off-by-one, ordering, encoding, stale state, races, missing cleanup, and similar.
2. For each class, write one property that must hold for every input in a generated range. Use the project's own property-test library if it has one (for example fast-check, Hypothesis, or proptest). If it has none, write a seeded generator so every failure can be replayed.
3. Check each property against the pre-fix code, in a separate worktree, before trusting it. The property must fail there. A property that passes on the buggy code is not evidence.
4. Keep the seed and the shrunk counterexample in the test output. A failing property is `Falsified` with that counterexample, not a reason to weaken the property.
5. Report which classes have a property, which were checked against the pre-fix code, and which have no property yet (`Unverified`).
