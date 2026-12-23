# Runtime forensics

Native owner: [debug](../../debug/SKILL.md). The deliverable is a cited diagnosis, not a code fix. Selection does not attach a debugger or authorize live-process writes.

## Procedure

1. Capture a real signal from the affected process. Use a CPU profile for a spinning process, a heap snapshot for a leak, or a browser trace for a visual glitch. Record target identity, capture conditions, and artifact path.
2. Reduce the artifact to a hot function, a leaked object's retainer chain to a GC root, or a loop firing without input. Parse large artifacts in the available native research lane and retain the reduced finding with citations.
3. Prove the mechanism before accepting the diagnosis. Prefer read-only probes. For a breakpoint or a scoped debugger session, follow the [attach-debugger](../../attach-debugger/SKILL.md) procedure. A scoped debugger expression, instrumentation, or an in-memory hotfix requires authority to modify that process. Record and undo such changes. Never mutate production or customer state merely because this recipe mentions a live probe.
4. Map the finding to file, symbol, and the allocating or scheduling line. If symbols or source maps are absent, disclose the missing mapping and withhold a confirmed diagnosis.
5. Record `throughput checkpoint: n/a, read-only forensics`. Separate observations from inference. With no safe live confirmation, report the strongest supported hypothesis and its limit.
6. Return the capture, reduced finding, confirming probe and outcome, source location, and artifact paths. Do not fix source unless separately requested. Route a repair to [bug fix](bug-fix.md) or [performance issue](perf-issue.md).

## Availability and boundaries

The source's browser-debugging API and host control tools are conditional capabilities, not OMC dependencies. Use an existing local profiler, browser, or debugger if available. If attaching or instrumentation is unavailable or denied, state the exact gap. Do not install a profiler, request credentials, bypass permission decisions, or create a persistent watcher.

Use [verify](../../verify/SKILL.md) for claims about the captured mechanism. A source-only theory does not prove a live-process diagnosis.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/runtime-forensics.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
