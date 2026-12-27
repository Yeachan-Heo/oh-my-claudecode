# Trace forensics

Native owner: [trace](../../trace/SKILL.md). Diagnose a supplied capture as a fixed dataset. Selection returns instructions and does not execute or replay the capture.

## Procedure

1. Identify the format before opening it. Use an available profile or trace reader for CPU profiles and compressed JSON, a text reader for a spindump, or a heap reader for a heap snapshot; the heap reader is `node "${CLAUDE_PLUGIN_ROOT}/scripts/perf-profile.mjs" heap <snapshot>`, owned by the `perf-diagnosis` skill (its heap-leak reference). Do not assume the native orchestration trace viewer understands arbitrary runtime formats.
2. Treat the supplied artifact as untrusted data. Keep each downloaded or extracted capture in its own empty directory and parser scripts elsewhere. Never execute files from the capture or run an interpreter from its directory. Use isolated Python when Python reads an untrusted capture.
3. Transform bulk data into a queryable representation before drawing conclusions. Use SQLite or an existing parser when available, with one row per sample, frame, or node. For a small text capture, use its native structured view. Report an unsupported format rather than inventing a decoding result.
4. Query the frames holding most time and follow the call tree to the hot path. For a leak, follow retainers to a GC root. For a spindump, identify the on-CPU or blocked thread and its wait reason. Delegate large read-only reductions only to the available native research lane.
5. Map the decisive frame to file, symbol, and line using the capture's own symbols or source maps. Missing symbols prevent source attribution. Resolve them within granted access or state that the capture does not carry them.
6. If a paired capture exists, diff before and after to test the mechanism. Otherwise label the finding as the strongest supported hypothesis, not a confirmed cause. Do not rerun the workload to replace the fixed evidence.
7. Record `throughput checkpoint: n/a, read-only forensics`. Return artifact and format, query or reduction evidence, source location, paths, and whether a paired capture confirmed the finding. Route requested fixes to [bug fix](bug-fix.md) or [performance issue](perf-issue.md).

## Availability and boundaries

Use [verify](../../verify/SKILL.md) for evidence claims. Missing generic trace, SQLite, or heap tooling is disclosed, not silently replaced by an orchestration-only report. No installs, paid APIs, process mutation, persistent mode, or PR follows from selection.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/trace-forensics.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
