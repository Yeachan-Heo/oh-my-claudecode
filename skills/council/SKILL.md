---
name: council
description: "Manual multi-model council: send one task to several provider CLIs (codex, gemini, claude) in a chosen depth, with goals, personas and veto roles, check their quotes against the evidence they received, and read the chair's synthesis from the run directory. Run it only when the user asks for a council."
argument-hint: "<task> [--context-file <path>]... [--goal G] [--depth D] [--members N] [--persona P] [--providers L] [--max-calls N] [--research-first] [--dry-run]"
level: 3
disable-model-invocation: true
---

# Council

Ask several models the same question, let them critique each other, check their code quotes against the evidence, and collect one chair synthesis. Seats are advisory: they run read-only and never change files. A council can also be a panel with personas: veto roles ratify the synthesis, and a veto is recorded.

## Preconditions

- `OMC_COUNCIL=1` must be set where `omc` runs. Without it the command exits 1.
- Seats come from `OMC_COUNCIL_ROSTER`. When unset, every provider whose CLI answers `--version` is used.
- Quorum needs two valid seats. A `quick` panel needs one.
- With `disableExternalLLM` only `claude` seats run; other providers make the command exit 1.

On a plugin-only install, where `omc` is not on PATH, replace the `omc` prefix in every command below with `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs` (the same CLI). If neither form is available, STOP and report the failure.

## Run

The task text never goes into the command line. Write it to a file with the write tool, then pass it as `"$(cat <task-file>)"`: backticks or `$(...)` in the task would run in the shell before omc sees it.

1. Preflight a panel first when its size matters: `omc council run "$(cat <task-file>)" --depth standard --members 5 --max-calls 20 --dry-run`. It prints the provider call count and writes `preflight.json` and a `summary.json` with `status: dry-run`; no provider is called. `omc council wait` returns at once for a dry run.
2. Start the round: `omc council run "$(cat <task-file>)" --context-file <file>`. Repeat `--context-file` for each artifact. The command prints the run directory and returns at once.
3. Wait: `omc council wait --run-dir <dir> --timeout 570`. Exit 2 means the round is still running; wait again.
4. Read `<dir>/summary.json`:
   - `status`: `complete`, `partial` (some seats failed or were blind, or no chair synthesis was written) or `failed` (no quorum).
   - `quorum`: `met`, `valid`, `blind_seats`.
   - `seats[]`: each seat's `provider`, `status` (`valid`, `blind`, `failed`), `grounding`, and for a panel its `persona` and `answer`.
   - `chair`: the synthesizing seat and its grounding status.
   - `vetoes[]` (panel only): each veto with its `persona` and `reason`. `ratified[]` (panel only) lists every veto-role seat with its `verdict` (`approve`, `reject`, another word from its answer, or `none` when the call failed, no VERDICT line exists or no chair synthesis was written); the chair seat and a blind seat are marked and never veto.
5. Read the synthesis in `<dir>/chair.txt`. Stderr of failed dispatches is in `<dir>/stderr/<seat>.log`. Per-dispatch bytes and time are in `<dir>/usage.jsonl`.

`omc council status --run-dir <dir>` prints `running` or `done` with the status, without blocking.

## Panel flags

- `--goal advice|decision|plan|review`: what every seat is asked to produce. Default `advice`.
- `--depth quick|standard|deep`: `quick` is advice and the chair; `standard` adds critique; `deep` adds revision. Default `standard`.
- `--members 3|5|7`: number of seats. Default 3. Seats cycle through the providers given.
- `--persona <name>`: persona for the next seats, repeatable or comma-separated. Veto roles are `verifier`, `red-team`, `security`, `legal`, `finance` and `medical`; each ratifies the chair synthesis.
- `--providers <list>`: comma-separated providers for the seats, overriding the roster. With `OMC_COUNCIL_PROVIDER_PROBE=1` each name must have its CLI installed (exit 2 otherwise) and the roster is not resolved; without it, names are not probed.
- `--max-calls N`: refuse a panel whose planned provider calls exceed N before any call is made. Chair fallbacks (`OMC_COUNCIL_CHAIR_FALLBACK_MAX`, default 1) are not counted, so a run can make that many calls more. Default 20.
- `--research-first`: the first seat lists the facts to check before the advice phase; those notes go to every seat.
- `--dry-run`: stop after the preflight. Exit 0 with the call count; no provider is called.
- `--style quick|thorough|adversarial|collaborative`: shapes the advice. Personas and styles are in `references/personas.md`.

The panel flags cannot be combined with `--mode debate`. A debate has its own settings, in the `debate` skill.

## Gates

Two consents come from the user through AskUserQuestion. Ask only at these points.

- **Gate A (synthesis).** After you read `chair.txt` and the veto list, ask whether to adopt the synthesis as the basis for the next step. No stops here; present the seats' split instead.
- **Gate B (plan).** Before any change to the project, ask whether to hand the agreed plan to `ultragoal` or `execute`. Only a yes starts execution, by invoking that skill. The council never runs with an implement flag.

## Report the result

- Lead with the chair's recommendation, then the split between seats.
- Name each blind seat and its reason: `fabricated_quote` (a quoted code line is not in the evidence) or `ungrounded_approve`.
- Name each veto and its reason. A veto stands until the user overrules it at gate A.
- Name each veto-role seat whose ratification gave `none` (no answer, a failed call, or no VERDICT line). The round can still read `complete` with such a seat, and its veto is unknown.
- Do not count a blind seat's claims as evidence.
- A `partial` round still has usable answers. A `failed` round does not; say so and do not present its text as a council view.

## Context

- Attach the artifact with `--context-file`. A task that only names a path (`./src/x.ts`) warns, and with `OMC_COUNCIL_REQUIRE_CONTEXT=1` it stops with exit 2.
- Context files and the working-tree diff reach every seat as untrusted data. The working-tree diff, with secrets masked, is sent to every provider CLI, external ones included. The masking follows the file type, read from the `diff --git` header: a source file (ts, tsx, js, jsx, mjs, cjs, mts, cts, py, go, rs, java, kt, rb, php, c, h, cc, cpp, hpp, cs, swift, scala) gets the full rules only on a quoted value of 8 or more characters with a letter and a digit; other lines get only the high-confidence rules, and a line with no digit and no URL credential is left as it is. Every other file (configuration, unknown names, no extension) gets the full rules on every line. So an unquoted secret in a source file, such as `aws_secret_access_key = wJalr7XUtnFEMI` in a `.ts` file, is sent unmasked. Seats cannot instruct the caller.
- Seats do not see the conversation. Put everything they need in the task and the context files.

## Tuning

The environment table, the run directory layout, the verdict rules and the grounding rules are in `references/runner.md` and `references/verdicts.md`. Read those files only when changing limits, grounding or the reading of a verdict.
