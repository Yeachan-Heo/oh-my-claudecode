---
name: tdd
description: Test-first at pre-agreed seams — one test, one implementation, tracer-bullet red/green; independent expected values; substitutions only at the seam's boundary class; launch Phase 4 reference.
---

# TDD

Red-green in small steps, at seams that were agreed in advance. In a launch run the seam list is C2's approved output; outside launch, agree the seams with the user before the first test exists — a seam nobody approved gets no tests.

## Iron Law

```text
NO PRODUCTION CODE WITHOUT A TEST THAT FAILED FIRST AT AN APPROVED SEAM WHERE A CONVENTIONAL TEST IS PRACTICAL
```

## The loop

One test → one implementation → repeat:

1. Write the next test at a seam. Run it. Watch it fail for the reason you expect — a test that cannot fail is not a test.
2. Implement the smallest change that turns it green.
3. Repeat. Each test is a tracer bullet: a narrow but complete path through the behavior, not a layer finished in isolation.

## Rules

- Expected values come from an independent source of truth — a spec line, a worked example, a documented output. Never from the implementation under test: a test that asserts what the code happens to do is a mirror, not a check.
- Substitute at the seam's declared boundary class only — in-process, locally substitutable, owned-remote port, or true-external, the class C2 records for each seam. No substitutes inside the boundary the test is exercising.
- Refactoring is not part of the loop. It belongs to the review stage; the repair worker owns it. Do not refactor mid-red-green.
- A bug fix starts with the failing test that reproduces it — reproduction before theory, the debugger's rule.
- When proposing a seam, say in one line what it catches and what it lets through — a seam choice nobody can price is a guess, not a decision.

## Rationalization table

| Excuse | Reality |
|--------|---------|
| "This change is too small for a test first" | No production code without a test that failed first. |
| "I will write the test right after the code" | Watch the test fail for the reason you expect. A test that cannot fail is not a test. |
| "A bug fix only needs the code change" | A bug fix starts with the failing test that reproduces it. |
| "I will refactor while the test is green" | Refactoring is not part of the loop. It belongs to the review stage. |
| "The expected value is whatever the code returns" | Expected values come from an independent source of truth, never from the implementation under test. |
| "A conventional test is impractical here" | Use the sanctioned fallback in "When a conventional test is impractical" and report that failing-before evidence is missing or partial. |

## When a conventional test is impractical

At an approved seam, when a conventional test would need broad harness
setup, slow end-to-end infrastructure, or production-only state, use the
closest already-permitted executable check instead — a targeted script,
manual reproduction command, snapshot comparison, log assertion, or focused
integration check. Report honestly that failing-before evidence is missing
or only partial. Do not bypass launch C2 approval, relax assertions or
timeouts, or build expensive infrastructure for a small fix.

## When no seam fits

If the behavior cannot be tested at any approved seam, stop and say so: report the missing seam as a finding (it feeds `architecture-survey` and `refit`) rather than inventing a seam or testing through internals.

## Output

- The seam list used, with boundary classes and each seam's catch/miss line
- Red/green evidence — the failing run and the passing run
- Any seam-absence findings

## Terminal State

```text
This phase is complete ONLY when every approved seam with a conventional test has a failing run and a passing run. When a conventional test is impractical or no seam fits, the phase is complete once the missing failing-before evidence or the missing seam is reported.
Then invoke `verify` when run standalone; in a launch or team run, return to the caller. Do not refactor or review from here.
```
