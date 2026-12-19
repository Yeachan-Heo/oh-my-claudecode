# Heap leak: snapshots, class growth, retainers

Source: qwen-code, `.qwen/skills/memory-leak-debug/SKILL.md`, Apache-2.0. The method is adapted; the text is rewritten. Use `trace-forensics` when the user supplies snapshots they already took. This reference covers capturing them.

## When

Memory rises with activity and does not fall back. Measure first: the same workload, same input, and the same number of repetitions for each sample.

## Capture

1. Start the process with `NODE_OPTIONS=--heapsnapshot-signal=SIGUSR2`. Note the PID of the Node process that does the work, not a launcher.
2. Take snapshot 1 with `kill -USR2 <pid>` after warm-up.
3. Run the same slice of work. Take snapshot 2, run the same slice again, and take snapshot 3.
4. Snapshots are written to the working directory as `Heap.*.heapsnapshot`. Keep them in the output directory and out of git.

A snapshot from a running process that you cannot restart needs a debugger attach. Ask the user before doing it.

## Read class growth

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/perf-profile.mjs" heap snap-1.heapsnapshot snap-3.heapsnapshot --top 15
```

The first row is the class whose instance count rose most between the two files. A class that grows across all three snapshots by a similar amount is the candidate. A class that jumps once and stays flat is usually a warm-up cache.

## Find what keeps it alive

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/perf-profile.mjs" heap snap-3.heapsnapshot --retainers <Class>
```

Each chain runs from a GC root (`end: root`) down to the instance, shortest first. Edges marked `weak` are skipped because they do not keep an object alive. The search covers six hops by default; `--depth N` searches up to N hops. `end: depth_limit` means no root was found in that range; the chain is partial and ends at the depth-limit node with the most retainers. `end: no_strong_retainer` means only weak edges or no edges hold the instance.

## Verify the fix

1. Apply the change.
2. Repeat the same capture and the same work.
3. Confirm the class count stops rising across the three snapshots. A lower count alone is not enough.

Report the class, the three counts, the retainer chain, and the result of the repeated run. Keep failed attempts in the report.
