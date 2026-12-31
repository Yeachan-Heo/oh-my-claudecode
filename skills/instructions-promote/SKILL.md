---
name: instructions-promote
description: Propose project-memory rules for AGENTS.md or CLAUDE.md as a reviewed PR with omc instructions plan and propose. Needs OMC_INSTRUCTIONS=1.
argument-hint: "[plan | propose | install-workflow] [--target AGENTS.md|CLAUDE.md]"
level: 2
disable-model-invocation: true
---

# Instructions promote

Turns the explicit rules in this machine's project memory into one reviewed pull request on the `omc/instructions` branch. Rules come from high-priority explicit directives that are still active, and from notes you wrote by hand. Learned notes are never proposed.

Requirements: `OMC_INSTRUCTIONS=1`, this repository's project memory (`project-memory.json`, readable; without it both commands exit 2), a repository with an `origin` remote, and `gh` logged in with rights to push a branch and open a PR. `plan` also reads the branch and the closed PRs, so it needs `origin` and `gh` too. Without the switch every command exits 2.

## Steps

1. `omc instructions plan [--target AGENTS.md|CLAUDE.md]` prints the change to the instruction file. It writes no instruction file. Read the `+` and `-` lines before going on.
2. `omc instructions propose [--target ...]` pushes `omc/instructions` as the bot, with the trailer `OMC-Instructions: plan <base sha>`, and opens the PR or refreshes its body. The push names the sha it read, so a commit pushed meanwhile makes it fail instead of overwriting it.
3. Review the PR as described in `references/review-rules.md`.
4. Once per repository, `omc instructions install-workflow` writes `.github/workflows/omc-instructions-closed.yml`. Commit that file yourself.

Exit codes: 0 done (nothing to change included), 2 wrong request or configuration, 3 the instruction file cannot be edited safely (over 256 KiB, not UTF-8, or it holds a private key block), 1 anything else. Fix a file that exits 3 by hand; omc never rewrites it.

## Weekly rhythm

Run steps 1 and 2 once a week, with `/loop 7d` (loops expire after 30 days, so renew them) or a timer running `OMC_INSTRUCTIONS=1 omc instructions propose` in the repository (needs a logged-in `gh`).

## Rules

- Never paste a token into a rule. Only some token shapes are masked, so read the output of `omc instructions plan` for secrets before you run `propose`; a masked token still leaves a wrong rule.
- The rules block is rewritten only from project memory that holds at least one directive (active or expired) or one manual note. An empty source set does not clear the block: when the file has text in its block and memory holds neither, `plan` and `propose` exit 2 and change nothing. To keep those rules, add a directive or a manual note. To drop them on purpose, delete the block by hand.
- An expired directive still counts, so its rules leave the block as it expires.
- Decline a rule by hand: delete its line from the PR branch. A deleted line counts as a decline. Details, including PRs closed with a conflict, are in `docs/REFERENCE.md` under `omc instructions`.
