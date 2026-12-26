---
name: features
description: Explain which OMC features exist and are on, and diagnose a feature that does not work. Shows effects before any change and switches a feature only after an explicit yes.
argument-hint: "[feature id, area, or question]"
---

# Features

Report and switch OMC features with `omc features`. Each feature has a state, effects, missing parts and a diagnosis. Report them; change nothing without a yes.

## Commands

Use only these four commands:

- `omc features list --group <id> --json`: under `features`, the features of one area, each with `id`, `title`, `state` and `missing`. Always pass `--group`.
- `omc features show <id> --json`: one feature, with its state, effects, missing parts, `appliesAfter` and docs.
- `omc features doctor <id> --json`: under `features`, one entry for the feature with its `findings`, each with `status`, `message` and `nextStep`.
- `omc features enable <id>`: turns the feature on. Run it only after the user says yes to the effects shown.

If `omc` is not in `PATH`, use `node "${CLAUDE_PLUGIN_ROOT}/bridge/cli.cjs" features ...` instead.

Areas and their ids: `memory`, `messages`, `browser`, `teams`, `planning`, `long-running`, `safety`, `code`, `git`, `cost`, `models`, `sessions`.

## Steps

1. **What can OMC do?** Map the user's words to one or more area ids. Run `omc features list --group <id> --json` for each and show the title, the state and the number of missing parts. For a general question, show the area list above and ask which area to look at.
2. **Why does a feature not work?** Run `omc features show <id> --json` and `omc features doctor <id> --json`. Report each finding (`ok`, `problem` or `unknown`), its message and its next step. `unknown` means the check did not answer in time; say so and do not guess.
3. **Turn a feature on.** Run `omc features show <id> --json`. Tell the user its effects, its missing parts and its `appliesAfter`. Then ask with AskUserQuestion: **No (default)** - Nothing changes. **Yes** - Turn it on. Run `omc features enable <id>` only after Yes, and show its output. Show a non-zero exit output verbatim.

## Rules

- Show effects and missing parts before any question that could lead to a change.
- An answer to another question is not consent. Ask again for each feature.
- A feature whose `show` output lists `modes` is not changed here; tell the user to set its mode in `omc features`.
- Never ask the user to paste a key, token or secret. If a key is missing, name it and say that the user sets it outside this chat.
- Never print a value read from a settings or config file; report only `set` or `not set`.
- Never change a switch that is not the one the user asked about.
