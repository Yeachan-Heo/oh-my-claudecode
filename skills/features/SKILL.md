---
name: features
description: Explain which OMC features exist and are on, and diagnose a feature that does not work. Shows effects before any change, and turns a feature or a bundle on or off only after an explicit answer.
argument-hint: "[feature id, bundle id, area, or question]"
disable-model-invocation: true
---

# Features

Report and switch OMC features and bundles with `omc features`. Each feature has a state, effects, missing parts and a diagnosis. A bundle is a named set of features that work together. Report them; change nothing without the user's answer.

## Commands

Use only these nine commands:

- `omc features list --group <id> --json`: under `features`, the features of one area, each with `id`, `title`, `state`, `effective` and `missing`. `effective` is the state with the default counted in (`on`, `off`, `depends` or `custom`); show it when `state` is `not set`. Always pass `--group`.
- `omc features show <id> --json`: one feature, with its state, `effects` (each with `text`, `when` and an optional `mode`), `missing`, `appliesAfter`, `docs`, `conflicts` (each with `other`, the id of the feature it gets in the way of, and `text`) and, for a feature with modes, `modes` (each with `value` and `label`).
- `omc features doctor <id> --json`: under `features`, one entry for the feature with its `findings`, each with `status`, `message` and `nextStep`.
- `omc features enable <id>` and `omc features enable <id> --mode <value>`: turn the feature on, in one of its `modes` when it has any.
- `omc features disable <id>`: turn the feature off.
- `omc features bundle list --group <id> --json`: under `bundles`, the bundles of one area, each with `id`, `title`, `state` (`on`, `off`, `partly`, `setup` or `hand`) and `places`. Always pass `--group`.
- `omc features bundle show <id> --json`: one bundle, with `guide` (`does`, `when`, `after`, `youNeed`), `members` (each with `feature`, `role`, `state` and `missing`, and `startsOff` and `without` when the bundle sets them), `choices` (each with `pick`: `one`, `any` or `all`), `uses` and `conflicts`.
- `omc features bundle enable <id> [--pick <id>] [--without <id>] [--with <id>]`: the plan of turning the bundle on. It saves nothing. To save the same plan, add `--plan <code> --yes`, and `--allow costs-money` or `--allow removes-protection` for each kind the user agreed to.
- `omc features bundle disable <id> [--also <id>]`: the plan of turning the bundle off. `--also` turns off a feature that the plan keeps. It saves nothing; to save, add `--plan <code> --yes` and `--allow` as for `enable`.

If `omc` is not in `PATH`, use `node "${CLAUDE_PLUGIN_ROOT}/bridge/cli.cjs" features ...` instead.

Areas and their ids: `code`, `git`, `planning`, `safety`, `memory`, `sessions`, `cost`, `messages`, `long-running`, `teams`, `browser`, `models`.

## Steps

1. **What can OMC do?** Map the user's words to one or more area ids. For each, run `omc features list --group <id> --json` and `omc features bundle list --group <id> --json`, and show the title, the state and the number of missing parts. For a general question, show the area list above and ask which area to look at.
2. **Why does a feature not work?** Run `omc features show <id> --json` and `omc features doctor <id> --json`. Report each finding (`ok`, `problem` or `unknown`), its message and its next step. `unknown` means the check did not answer in time; say so and do not guess.
3. **Turn a feature on.** Run `omc features show <id> --json`. Tell the user the effects with `when` `on`, the missing parts, the `conflicts` (each `text`, with the feature it gets in the way of) and the `appliesAfter`, before any question. A `mode` on an effect means it applies only in that mode.
   - No `modes` in the output: use AskUserQuestion: **No (default)** - Nothing changes. **Yes** - Turn it on. Run `omc features enable <id>` only after Yes, and show its output.
   - `modes` in the output: show the effects of each mode from the `omc features show <id> --json` output first. Then use AskUserQuestion with one option per entry of `modes`, labeled with its `label`, plus **No (default)** - Nothing changes. Run `omc features enable <id> --mode <value>` only after the user picks that mode, and show its output. Never run `enable` without `--mode` for such a feature.
4. **Turn a feature off.** Run `omc features show <id> --json`. Tell the user the effects with `when` `off`, the missing parts, the `conflicts` (each `text`, with the feature it gets in the way of) and the `appliesAfter`, before any question. Then use AskUserQuestion: **No (default)** - Nothing changes. **Yes** - Turn it off. Run `omc features disable <id>` only after Yes, and show its output.
5. **Show a bundle.** Run `omc features bundle show <id> --json`. Tell the user what it does (`guide`), its parts and add-ons with their `missing`, its `choices` and its `conflicts`. A bundle in state `setup` has a switch on that a missing part blocks; name that part.
6. **Turn a bundle on.** Run `omc features bundle show <id> --json` first (step 5).
   - For each `choices` entry with pick `one` or `any` where no route is on, and each `uses` entry with several ids and none on, show the routes as a numbered list, ready routes first, and say how many may be picked: one for `one`, several for `any`. Pass each number as `--pick <id>`. A ready route is not on until it is picked, so ask even when one is ready.
   - Pass the parts and add-ons the user leaves out as `--without <id>`. A part or add-on that starts off (`startsOff` in its `members` entry from `show --json`, left in the plan with its reason) stays off unless the user asks for it: pass each one the user wants as `--with <id>`.
   - Run `omc features bundle enable <id> [--pick <id>] [--without <id>] [--with <id>]` without `--yes`. It prints the plan and saves nothing. Show the plan with its warnings, its `Sends data` and `Runs in the background` lines.
   - For each consent kind the plan lists, use AskUserQuestion once, with the kind in the question: `costs-money` ("This bundle costs money") or `removes-protection` ("This change removes protection"). Options: **No (default)** - Nothing changes for that kind. **Yes** - Agree to that kind. A No to a part or add-on: leave it out with `--without <id>` and show the plan again. A No to anything else: stop work on this bundle.
   - Run `omc features bundle enable <id> [--pick <id>] [--without <id>] [--with <id>]` without `--yes` again, with the answers so far, and show the plan it prints. Its code is the one to save.
   - Use AskUserQuestion once: "Save this bundle plan?" Options: **No (default)** - Nothing is saved. **Yes** - Save the plan.
   - Run `omc features bundle enable <id> [--pick <id>] [--without <id>] [--with <id>] --plan <code> --yes [--allow costs-money] [--allow removes-protection]` only after Yes, with each `--allow` only for a kind the user agreed to. Take `<code>` from the latest plan. If the output shows another code, show the new plan and ask again. Show the output.
7. **Turn a bundle off.** Run `omc features bundle disable <id>` without `--yes`. It prints the plan: the switches it turns off or resets, the features it keeps and why, and the switches set by hand. Show it. For each feature the plan keeps that the user also wants off, use AskUserQuestion once: **No (default)** - Keep it. **Yes** - Turn it off too.
   - Run `omc features bundle disable <id> [--also <id>]` without `--yes`, with `--also` for each feature the user said Yes to, and show the plan it prints. Its code is the one to save.
   - For each consent kind that plan lists, use AskUserQuestion once per kind, as in step 6. A No to a kind stops work on this bundle: `bundle disable` has no `--without`, and passing it exits 1. A feature that the plan keeps for removing protection can also be turned off alone: follow step 4, and only for a feature the user asked about; then run the plan command above again, since its code changes.
   - Show again the plan that the last `omc features bundle disable <id> [--also <id>]` printed. Then use AskUserQuestion once: "Save this bundle plan?" Options: **No (default)** - Nothing is saved. **Yes** - Save the plan.
   - Run `omc features bundle disable <id> [--also <id>] --plan <code> --yes [--allow costs-money] [--allow removes-protection]` only after Yes. Pass `--also` for each feature the user agreed to turn off, and `--allow` only for a kind the user agreed to. Never add one the user did not answer Yes to. If the output shows another code, show the new plan and ask again. Show the output.

Show a non-zero exit output verbatim in steps 3, 4, 6 and 7.

## Rules

- Show effects and missing parts before any question that could lead to a change.
- An answer to another question is not consent. Ask again for each feature, each bundle and each consent kind.
- Showing a plan is not consent. Save only the plan the user saw, with its `--plan <code>`.
- Never ask the user to paste a key, token or secret. If a key is missing, name it and say that the user sets it outside this chat.
- Never print a value read from a settings or config file; report only `set` or `not set`.
- Never change a switch that is not the one the user asked about.
- After a saved bundle plan, run `omc features show <id> --json` for each feature it changed and tell the user its `appliesAfter`; `bundle show` and the plan do not carry it.
