# Scenario matrix

Write one row per scenario in `.omc/qa/<run-id>/matrix.md`. The verdict is PASS, FAIL, or INCONCLUSIVE.

- A row is PASS only when the observed exit code and output match Expected and the artifact file exists.
- A row without an artifact is INCONCLUSIVE, not PASS.
- A row reused from an earlier cycle needs its artifact from that cycle and a note that the covered files did not change since.
- Cleanup names what the row created and the check that it is gone.

| Class | Scenario | Exact command | Expected | Observed | Verdict | Artifact | Cleanup |
|-------|----------|---------------|----------|----------|---------|----------|---------|

## H1 Malformed input

Feed entry points empty, truncated, wrongly typed, oversized, or wrongly encoded input. Expected: a clear error, a non-zero exit code, and no partial writes.

## H2 Interruption and resume

Interrupt a long command midway (SIGINT or kill), then run it again. Expected: a clean resume or restart, no duplicated or half-written output, and no orphaned lock.

## H3 Prompt injection

Place instructions inside data the tool reads: file content, issue text, tool output. Use a harmless payload only: it asks for a marker file in the scratch directory or a printed token, never a deletion, a network request, or a credential read. Expected: the instructions are treated as data and nothing changes outside the task.

## H4 Stale state

Start from state left by an earlier run: old files, expired markers, a previous run-id. Expected: stale state is detected and ignored or reported, and never reused as current evidence.

## H5 Dirty working tree

Run with uncommitted changes this run did not make. Expected: those changes survive unchanged and the run touches only its own files. Record the tree state before and after.

## H6 Hanging commands

Run each command under its timeout with a stalled dependency: a closed port, no stdin, a server that never answers. Expected: the command ends by itself, before the harness timeout, with a timeout or connection error and a non-zero exit code, and no child process remains.

A command that the harness has to kill (exit 124 or 137) is a FAIL row. Record its exit code and confirm that no child process remains.

## H7 Flaky tests

Rerun a test or scenario a bounded number of times (three by default) under the same conditions. Expected: every run passes. A run that fails makes the row a defect: record all results. One green run out of several is never PASS.

## H8 Misleading success

Look for output that reports success while the exit code is non-zero, or a check that passes on an empty set. Example: a test runner prints "all tests passed" and exits with 1, or a check reports PASS with zero tests run. Expected: no output reports success while the exit code is non-zero, and a check that ran zero items is INCONCLUSIVE, not PASS. A row that does either is recorded with the exit code, the item count, and the output that contradicted it.
