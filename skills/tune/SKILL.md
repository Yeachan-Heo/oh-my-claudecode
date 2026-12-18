---
name: tune
description: Offline tuners of learned skills and user preferences (off by default). Shows the switch, switches on or off, runs the tuners, reviews, confirms or rejects a proposed correction, and reverts a tuned skill.
disable-model-invocation: true
allowed-tools: Bash(omc tune *)
---

# Tune

Run `omc tune $ARGUMENTS` with the Bash tool and show the output exactly as it was printed.

- Without arguments, run `omc tune status`.
- `on` and `off` switch the tuners. A run needs `on`. Before `on`, say that each run makes model calls that cost money, and limited by `OMC_TUNER_DAILY_CALLS` per tuner per day.
- `run [all|skills|preferences]` makes model calls now. Run it only when the user asks for it.
- `review` lists the proposed corrections of directives, with their ids.
- `confirm` and `reject` only when the user names the correction by its id. Never choose a correction for the user.
- `revert <skill>` restores the previous text of a tuned skill.
