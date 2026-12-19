# Alignment Workflow Reference

<!-- Adapted from qwen-code (Apache-2.0), modified; see NOTICE-qwen-code.md. -->

The alignment phase starts after the target project has a candidate implementation. Use it to create a tight loop: run the selected reference agent and the target project, compare traces, patch the target, and rerun only the failing scenario.

## Trace Inputs

Expected raw capture layout:

```text
.omc/repro-runs/<scenario>/
  reference/
    http.jsonl
    command.stdout
    command.stderr
    command.exit
    state-before/state-manifest.json
    state-after/state-manifest.json
    state-diff/state-diff.md
  target/
    http.jsonl
    command.stdout
    command.stderr
    command.exit
```

Use capture scripts from the `agent-reproduce-feature` skill for raw capture, or use
`run_pair_capture.sh` for simple non-interactive shell scenarios. Set
`REPRO_REFERENCE_AGENT=codex` or `REPRO_REFERENCE_AGENT=claude-code` with the
paired runner to capture reference-agent state automatically.

## Normalization

`normalize_trace.py` reads mitm JSONL output and emits stable JSON:

- request method and URL path
- JSON request body summary
- message role order and brief content hashes
- tool/function names
- schema required fields
- response status code

It intentionally drops:

- timestamps
- authorization and cookie headers
- provider request IDs
- full message text unless needed for a hash

## Pairing

`compare_traces.py` pairs the requests of the two traces in passes, each pass in order within its group:

1. By method, URL path (query included), model and tool names. Requests that pair here are compared in full.
2. The leftovers, by method, URL path, model and whether they carry tools. A request without tools never takes a partner that has tools.
3. The leftovers, by method and tool names. The target project often sends another model or endpoint than the reference agent, so a request can pair on its tools alone.
4. The leftover requests that carry tools, by the most tool names they share with a request of the same method. A target that changed its model, its endpoint and one tool still pairs with its reference. A request that shares no tool name pairs with nothing.

Every pair is compared in full, and a different URL path or model is reported on the pair, as a difference of that request.

A request with no partner in any pass is reported on its own side (`missing_in_right` or `extra_in_right`). An extra auxiliary call on one side, such as a title or quota call, therefore shows up alone and does not shift the later pairs.

## Diff Triage

High priority:

- missing request entirely
- wrong endpoint family
- missing tool/function schema
- incompatible required fields or enum values
- slash command not routed to the same behavior class
- state changes that prove the feature writes config, memory, permissions, or
  another user-visible local store

Medium priority:

- prompt role ordering differences
- terminal output phrasing differences
- streaming versus non-streaming if users can observe it
- unexplained state changes that plausibly affect future runs

Low priority:

- timestamps, IDs, token counts
- harmless wording differences
- extra target-side metadata ignored by the provider

## Iteration Loop

1. Pick the highest-priority unexplained mismatch.
2. Patch only the likely owner module in the target project.
3. Run the focused test/smoke path.
4. Capture only the affected scenario again.
5. Refresh the reference state diff if the suspected mismatch involves local
   state.
6. Normalize and compare again.

Stop when the target behavior is compatible and remaining differences are either irrelevant or explicitly documented.
