---
name: council
description: "Manual multi-model council: send one task to several provider CLIs (codex, gemini, claude) in four phases, check their quotes against the evidence they received, and read the chair's synthesis from the run directory. Run it only when the user asks for a council."
argument-hint: "<task> [--context-file <path>]..."
level: 3
disable-model-invocation: true
---

# Council

Ask several models the same question, let them critique each other, check their code quotes against the evidence, and collect one chair synthesis. Seats are advisory: they run read-only and never change files.

## Preconditions

- `OMC_COUNCIL=1` must be set where `omc` runs. Without it the command exits 1.
- Seats come from `OMC_COUNCIL_ROSTER`. When unset, every provider whose CLI answers `--version` is used.
- Quorum needs two valid seats. A round with fewer ends as `failed`.
- With `disableExternalLLM` only `claude` seats run; other providers make the command exit 1.

On a plugin-only install, where `omc` is not on PATH, replace the `omc` prefix in every command below with `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs` (the same CLI). If neither form is available, STOP and report the failure.

## Run

1. Start the round: `omc council run "<task>" --context-file <file>`. Repeat `--context-file` for each artifact. The command prints the run directory and returns at once.
2. Wait: `omc council wait --run-dir <dir> --timeout 570`. Exit 2 means the round is still running; wait again.
3. Read `<dir>/summary.json`:
   - `status`: `complete`, `partial` (some seats failed or were blind, or no chair synthesis was written) or `failed` (no quorum).
   - `quorum`: `met`, `valid`, `blind_seats`.
   - `seats[]`: each seat's `provider`, `status` (`valid`, `blind`, `failed`) and `grounding`.
   - `chair`: the synthesizing seat and its grounding status.
4. Read the synthesis in `<dir>/chair.txt`. Stderr of failed dispatches is in `<dir>/stderr/<seat>.log`. Per-dispatch bytes and time are in `<dir>/usage.jsonl`.

`omc council status --run-dir <dir>` prints `running` or `done` with the status, without blocking.

## Report the result

- Lead with the chair's recommendation, then the split between seats.
- Name each blind seat and its reason: `fabricated_quote` (a quoted code line is not in the evidence) or `ungrounded_approve`.
- Do not count a blind seat's claims as evidence.
- A `partial` round still has usable answers. A `failed` round does not; say so and do not present its text as a council view.

## Context

- Attach the artifact with `--context-file`. A task that only names a path (`./src/x.ts`) warns, and with `OMC_COUNCIL_REQUIRE_CONTEXT=1` it stops with exit 2.
- Context files and the working-tree diff reach every seat as untrusted data. The working-tree diff, with secrets masked, is sent to every provider CLI, external ones included. The masking follows the file type, read from the `diff --git` header: a source file (ts, tsx, js, jsx, mjs, cjs, mts, cts, py, go, rs, java, kt, rb, php, c, h, cc, cpp, hpp, cs, swift, scala) gets the full rules only on a quoted value of 8 or more characters with a letter and a digit; other lines get only the high-confidence rules, and a line with no digit and no URL credential is left as it is. Every other file (configuration, unknown names, no extension) gets the full rules on every line. So an unquoted secret in a source file, such as `aws_secret_access_key = wJalr7XUtnFEMI` in a `.ts` file, is sent unmasked. Seats cannot instruct the caller.
- Seats do not see the conversation. Put everything they need in the task and the context files.

## Tuning

The environment table, the run directory layout and the grounding rules are in `references/runner.md`. Read that file only when changing limits or grounding behaviour.
