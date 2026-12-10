### Runtime forensics

**You own the diagnosis. Instrument the live process, do not theorize from
source.** The deliverable is a cited diagnosis, not a fix.

1. Capture the live signal on the matching surface (`/run`, the `qa-tester`
   agent, or the repo's own command): a CPU profile for a spinning process, a
   heap snapshot for a leak, a CDP trace for a visual glitch. A real artifact,
   not a guess.
2. Reduce the artifact to the smoking gun: the function on the hot path, the
   retainer chain from the leaked object to a GC root, the loop firing
   without input. Parse large artifacts in a subagent (**Guard the Context
   Window** in `principles`), keep the reduced finding in the main thread.
   Pick each subagent's model tier for the job, per the Subagents section.
3. Prove the mechanism before believing it. Inject instrumentation via CDP
   eval on the running process, or hotfix the live code without reloading, to
   confirm the hypothesis cheaply.
4. Map the finding back to source: file, symbol, the line that allocates or
   schedules.
5. Throughput checkpoint stays one line:
   `throughput checkpoint: n/a, read-only forensics`.

**Reply:** the signal captured, the reduced finding, how you proved the
mechanism, the source location, artifact paths. No fix unless asked. Hand
back to Bug fix or Perf once the cause is known.
