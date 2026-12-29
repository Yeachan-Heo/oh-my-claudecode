---
name: features
description: Explain which OMC features exist and are on, and diagnose a feature that does not work. Shows effects before any change, and turns a feature on or off only after an explicit answer.
argument-hint: "[feature id, area, or question]"
disable-model-invocation: true
---

# Features

Report and switch OMC features with `omc features`. Each feature has a state, effects, missing parts and a diagnosis. Report them; change nothing without the user's answer.

## Commands

Use only these five commands:

- `omc features list --group <id> --json`: under `features`, the features of one area, each with `id`, `title`, `state` and `missing`. Always pass `--group`.
- `omc features show <id> --json`: one feature, with its state, `effects` (each with `text`, `when` and an optional `mode`), `missing`, `appliesAfter`, `docs` and, for a feature with modes, `modes` (each with `value` and `label`).
- `omc features doctor <id> --json`: under `features`, one entry for the feature with its `findings`, each with `status`, `message` and `nextStep`.
- `omc features enable <id>` and `omc features enable <id> --mode <value>`: turn the feature on, in one of its `modes` when it has any.
- `omc features disable <id>`: turn the feature off.

If `omc` is not in `PATH`, use `node "${CLAUDE_PLUGIN_ROOT}/bridge/cli.cjs" features ...` instead.

Areas and their ids: `memory`, `messages`, `browser`, `teams`, `planning`, `long-running`, `safety`, `code`, `git`, `cost`, `models`, `sessions`.

## Steps

1. **What can OMC do?** Map the user's words to one or more area ids. Run `omc features list --group <id> --json` for each and show the title, the state and the number of missing parts. For a general question, show the area list above and ask which area to look at.
2. **Why does a feature not work?** Run `omc features show <id> --json` and `omc features doctor <id> --json`. Report each finding (`ok`, `problem` or `unknown`), its message and its next step. `unknown` means the check did not answer in time; say so and do not guess.
3. **Turn a feature on.** Run `omc features show <id> --json`. Tell the user the effects with `when` `on`, the missing parts and the `appliesAfter`. A `mode` on an effect means it applies only in that mode.
   - No `modes` in the output: use AskUserQuestion: **No (default)** - Nothing changes. **Yes** - Turn it on. Run `omc features enable <id>` only after Yes, and show its output.
   - `modes` in the output: show the effects of each mode from the `omc features show <id> --json` output first. Then use AskUserQuestion with one option per entry of `modes`, labeled with its `label`, plus **No (default)** - Nothing changes. Run `omc features enable <id> --mode <value>` only after the user picks that mode, and show its output. Never run `enable` without `--mode` for such a feature.
4. **Turn a feature off.** Run `omc features show <id> --json`. Tell the user the effects with `when` `off`, the missing parts and the `appliesAfter`. Then use AskUserQuestion: **No (default)** - Nothing changes. **Yes** - Turn it off. Run `omc features disable <id>` only after Yes, and show its output.

Show a non-zero exit output verbatim in steps 3 and 4.

## Rules

- Show effects and missing parts before any question that could lead to a change.
- An answer to another question is not consent. Ask again for each feature.
- Never ask the user to paste a key, token or secret. If a key is missing, name it and say that the user sets it outside this chat.
- Never print a value read from a settings or config file; report only `set` or `not set`.
- Never change a switch that is not the one the user asked about.
