---
name: perf-diagnosis
description: Diagnose where time or memory goes in a slow local operation by planning a profiler run and reading the capture back. Manual only; the script never runs the target and never installs a profiler.
argument-hint: "[plan --tool <tool> ... | inspect --profile-json <file>]"
level: 3
metadata:
  credits:
    heap-leak: qwen-code
    license: Apache-2.0
disable-model-invocation: true
---

# Performance Diagnosis

Use this when a measured slow operation needs a cause: which stacks take the time, or which code allocates the memory. It finds a hypothesis. It does not prove a root cause or a speedup.

Before reporting any timing or speedup, apply `/oh-my-claudecode:benchmark-checklist`: write the claim and threshold first, and run the timing and the profile in separate runs.

## Choose the observation

No profiler answers every question. Pick the one that matches the missing evidence:

| Question | Tool | Limit to keep in mind |
| --- | --- | --- |
| Python CLI startup, blocked calls, wall time | `pyinstrument` | Observes one thread; subprocess CPU needs its own capture |
| Python thread stacks on Linux | `py-spy` | `--idle` includes waits; idle weights are not CPU use |
| Python or native allocation churn, peak memory | `memray` | Instrumentation changes cost; read with Memray's own reporter |
| JS/TS CPU time | `node-cpu` | Profile the real worker process, not a launcher |
| JS/TS heap allocation | `node-heap` | Read the `.heapprofile` in the runtime heap viewer; `inspect` rejects it |

Kernel, disk, lock, or off-CPU waits need OS tooling (perf, BCC, samply, Instruments). This skill does not drive those.

## Procedure

1. **Measure the original command without profiling.** Pin source, input, cold or warm state, and host load. One sample is not evidence.
2. **Plan the capture.** Run the plan command; it prints `profile_argv` and does not execute anything:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/perf-profile.mjs" plan \
     --tool node-cpu --command-json '["node","app.js","--flag"]' \
     --output-directory .omc/perf/run-1
   ```

   `--command-json` is the uninstrumented baseline as a JSON array of strings. Use a fresh output directory that your `.gitignore` excludes.
3. **Run `profile_argv` yourself** as an argv array, without a shell. Check the target's exit status and confirm that the profile file exists. A plan does not prove the tool is installed.
4. **Read the capture back:**

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/perf-profile.mjs" inspect \
     --profile-json .omc/perf/run-1/profile.cpuprofile --top 15
   ```

   The output keeps self and inclusive hotspots as separate rankings, per profile and per thread. Do not add inclusive rows together or treat weights as elapsed time.
5. **Test the hypothesis with a controlled change.** Separate the caller, the shared transport, and the provider cost. Then rerun the unchanged uninstrumented workload and its semantic checks. Keep failed and untested rows in the report.

## Recipe rules

- `pyinstrument` and `memray` take a script or `-m module` target. Interpreter flags such as `-X dev` before the script are refused.
- Targets that already pass `--cpu-prof` or `--heap-prof` are refused. Profile an uninstrumented command.
- `py-spy` writes its own progress lines to the same stdout as the target. Capture the target's structured output and exit status separately.
- On macOS, `py-spy` needs process-inspection privileges. Do not add `sudo` or change SIP.

## Limits of `inspect`

- Accepts Speedscope `sampled` and `evented` files, and V8 `.cpuprofile` files. Time units are converted to milliseconds.
- Files above 16 MiB are refused. Shorten the capture; nothing is truncated.
- Empty, malformed, or unsupported files exit with code 2 and a message on stderr. A successful run always prints a result.
- The result is bounded by a work limit and by the `--top` count (1 to 50, default 15). An oversized request fails with an explicit message.

## Heap leaks

For a suspected leak, compare heap snapshots with `node "${CLAUDE_PLUGIN_ROOT}/scripts/perf-profile.mjs" heap <a> [<b>]` and follow [heap leak](references/heap-leak.md). Snapshots hold application data; keep them in the output directory too.

## Privacy

Profiles contain file paths, function names, and sometimes command arguments. Keep them in the output directory. Do not paste raw profiles into issues, PRs, or telemetry.

## Ownership

The script only plans and reads. It does not install profilers, attach to a running process, change dependencies, or start collection on its own. Profilers are installed by the owner in an isolated environment.
