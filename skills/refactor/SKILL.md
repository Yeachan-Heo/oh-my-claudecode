---
name: refactor
description: "Behavior-preserving refactor: intent gate, code map, test assessment, verified plan, then one checked step at a time. Asks before editing an open request; blocks code that has no tests."
argument-hint: "<goal> [--scope=file|module|project] [--strategy=safe|aggressive]"
disable-model-invocation: true
metadata:
  credits:
    refactor-procedure: oh-my-openagent (idea only; text written for OMC)
---

# Refactor

Change how code is structured without changing what it does. Every step ends with the same observable behavior and a passing check. If you cannot say what must stay the same, you are not ready to refactor.

## Arguments

- `<goal>`: a structural outcome ("split the parser into lexer and grammar"), not a quality word ("clean this up").
- `--scope=file|module|project`: how far edits may reach. Default `file`. `module` stays inside one directory tree. `project` allows cross-module renames and moves.
- `--strategy=safe|aggressive`: default `safe`. `safe` runs one plan step per edit cycle. `aggressive` batches several plan steps per cycle; every check still runs before the batch is accepted.

## Phase 0: Intent gate

1. Read the goal. If it names the structure to change and the outcome, go to Phase 1.
2. If the goal is open ("improve", "tidy up", "clean up") with no target or outcome, ask one question before any edit: what should be true afterwards. Stop there. Make no edits and run no write commands until the user answers.
3. Reject any `--scope` or `--strategy` value outside its list and show the allowed values.

## Phase 1: Explore in parallel

Start `explore` agents in parallel, one per area the goal touches: entry points, callers, existing tests, local conventions. Wait for all of them before Phase 2.

## Phase 2: Code map

For each symbol the change touches:

- `lsp_find_references` (file, line, character) for every use the language server sees.
- `ast_grep_search` for call shapes and string-keyed uses the language server misses.

Write the map as a table: symbol, definition, references, tests that exercise it.

## Phase 3: Test assessment

Judge the tests that cover the mapped code. Then:

- **No tests blocks the refactor.** If the touched behavior has no test, stop and hand off to `/oh-my-claudecode:tdd` to write characterization tests first. Return to Phase 1 once they pass on the unchanged code.
- **Low coverage pauses the refactor.** If the behavior has only indirect or partial tests, report the gap with file paths and ask one question: add tests first, or accept the risk. Do not edit until the user answers.

## Phase 4: Plan

Start the `planner` agent with the map and the test assessment. The plan is an ordered list. Each step names the files it edits, the command that checks it, and the behavior that must not change. Show the plan in your reply before Phase 5.

## Phase 5: Step by step

For each plan step, in order:

1. Edit the smallest set of files the step needs.
2. Run `lsp_diagnostics` on each edited file. Any new error stops the step.
3. Run the tests that cover the touched code. A failure stops the step.
4. Undo only this step's edits if it cannot be fixed. Never undo changes you did not make.

Tool rules:

- `lsp_rename` without `apply: true` returns the edit list only; do not pass `apply`. Use the list to preview, then apply the edits with the edit tool. Only `apply: true` with `OMC_LSP_APPLY=1` set writes the edits.
- `ast_grep_replace` defaults to `dryRun: true`. Review the preview against the plan, then set `dryRun: false` for that pattern only.

## Phase 6: Verify

Run `/oh-my-claudecode:verify` on the final diff. It checks the claim "behavior is unchanged" with evidence from the test runs. Report the commands run and their results. A claim without a run is not verified.

## Team mode

For work that splits into disjoint file groups, read [team mode](references/team-mode.md).

## Stop rules

- Never edit before Phase 0 passes.
- Never start Phase 5 with an untested touched behavior.
- Stop at the first failed check. Do not continue to the next step.
