# Bug fix

Native owner: [debug](../../debug/SKILL.md). Selection returns instructions only. It does not run a fix, start persistence, or authorize publishing.

## Procedure

1. Reproduce the reported failure on the same CLI, UI, service, or runtime where the user encounters it. Drive an available local control tool yourself. If the target is unreachable, record exactly which access or interaction is missing and what you tried. A unit test on a different interface is not proof that the reported bug is gone.
2. Trace the subsystem and consult [why](../../why/SKILL.md) for regression history. State competing mechanisms and choose the next probe that eliminates the most remaining possibilities. Use logs or scoped instrumentation when state is unclear. Synthesize the trigger or narrow its conditions when a direct repro does not fire.
3. Confirm the surviving mechanism with runtime evidence before designing a fix or requesting review. Remove instrumentation and speculative changes whose hypothesis was disproved. A precaution that merely might help does not ship.
4. If the fix crosses a function boundary, use [architect](../../architect/SKILL.md) before [plan](../../plan/SKILL.md). Keep any planning output pending approval until implementation is authorized. Then route the smallest evidence-backed fix through [execute](../../execute/SKILL.md), with named files and success criteria. The native executor owns implementation, not a second recipe scheduler.
5. Run the original repro again on the same interface, then the relevant regression checks. Route separate judgment through [review](../../review/SKILL.md) and proof through [verify](../../verify/SKILL.md). Wrong-interface or inconclusive results fail the completion claim.
6. When a cheap local regression test exists, use [tdd](../../tdd/SKILL.md) to capture RED before GREEN. Record exact commands, outputs, and exit codes. For an expensive or unclear integration path, disclose why the runtime repro is the evidence instead.
7. Only after a separate publishing authorization, use [opening a PR](opening-a-pr.md). Preserve the failing-repro-before-fix order in any authorized commit series.

## Availability and boundaries

Use available native CLI or browser control. The source's host-specific control tools and loop command are not bundled prerequisites. Do not install them or create a watcher, loop, new permission policy, or paid API call to compensate. Missing access means unverified, not passed. Commit, push, and PR creation remain separately authorized.

Return what broke, the proven cause, the fix, and the verbatim failing-then-passing repro output with artifact locations.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/bug-fix.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
