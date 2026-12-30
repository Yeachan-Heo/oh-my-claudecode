# Mode 1: speed

Goal: a 10x to 100x gain on one named operation, with the claim written before any run.

1. Measure the baseline first. Set the claim, the threshold, and the workload, then load and follow `benchmark-checklist` through `skill-router`: run the original and the changed code alternately (A, B, A, B), at least five runs each, and report the median and the range.
2. Find the hotspot with `perf-diagnosis`: plan the capture, run the target yourself, and read the profile back. Keep self time and inclusive time apart.
3. Apply the elimination lens. Before tuning local code, ask which structural assumption must change to remove a whole class of cost, or which layer can be deleted outright. Typical answers: a full scan where a provably sound prefilter would do; repeated subprocess or IPC round-trips; redundant decoding or allocation; a missing index or batching.
4. Write two to four structural options. For each, give the expected gain and the fraction of total time it can touch. Amdahl's bound caps the result at 1 / (1 - f), so an option that touches 10% of the time cannot yield a 10x gain.
5. Implement the best option alone. Rerun the unchanged baseline workload and its semantic checks. Report the result as `Proved` only when the measured change clears the threshold; otherwise report it as `Falsified` or `Unverified`.

Use controlled interventions that separate caller cost, shared semantics, and backend cost. Any fast path or cache needs a written invariant that guarantees equal results, and a test at the boundary where that invariant could break.

Source: loopx/skills/loopx-performance-diagnosis/SKILL.md:50-54 (Apache-2.0). The elimination lens above is adapted from that step.
