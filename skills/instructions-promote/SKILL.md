---
name: instructions-promote
description: Propose project-memory rules for AGENTS.md or CLAUDE.md as a reviewed PR with omc instructions plan and propose. Needs OMC_INSTRUCTIONS=1.
argument-hint: "[plan | propose | install-workflow] [--target AGENTS.md|CLAUDE.md]"
level: 2
disable-model-invocation: true
---

# Instructions promote

Turns the explicit rules in this machine's project memory into one reviewed pull request on the `omc/instructions` branch. Rules come from high-priority explicit directives that are still active, and from notes you wrote by hand. Learned notes are never proposed.

Requirements: `OMC_INSTRUCTIONS=1`, a repository with an `origin` remote, and `gh` logged in with rights to push a branch and open a PR. Without the switch every command exits 2.

## Steps

1. `omc instructions plan [--target AGENTS.md|CLAUDE.md]` prints the change to the instruction file. It writes nothing. Read the `+` and `-` lines before going on.
2. `omc instructions propose [--target ...]` pushes `omc/instructions` as the bot, with the trailer `OMC-Instructions: plan <base sha>`, and opens the PR or refreshes its body. It never force-pushes.
3. Review the PR as described in `references/review-rules.md`.
4. Once per repository, `omc instructions install-workflow` writes `.github/workflows/omc-instructions-closed.yml`. It records the rules a person declined by closing the PR. Commit that file yourself.

Exit codes: 0 done (nothing to change included), 2 wrong request or configuration, 3 the instruction file cannot be edited safely (over 256 KiB, not UTF-8, or it holds a private key block), 1 anything else. Fix a file that exits 3 by hand; omc never rewrites it.

## Weekly rhythm

Run steps 1 and 2 once a week. Two ways:

- `/loop 7d` with this skill. Loops expire after 30 days, so renew them.
- A systemd or cron timer that runs `OMC_INSTRUCTIONS=1 omc instructions propose` in the repository. It needs a logged-in `gh`.

## Rules

- Never paste a token into a rule. Tokens are masked in the output, but the rule is still wrong.
- A person's commit on the branch makes omc stop and leave the PR alone. Merge or close that PR; the next `propose` starts a fresh one.
