---
name: instructions-promote
description: Propose project-memory rules for AGENTS.md or CLAUDE.md as a reviewed PR with omc instructions plan and propose. Needs OMC_INSTRUCTIONS=1.
argument-hint: "[plan | propose | install-workflow] [--target AGENTS.md|CLAUDE.md]"
level: 2
disable-model-invocation: true
---

# Instructions promote

Turns the explicit rules in this machine's project memory into one reviewed pull request on the `omc/instructions` branch. Rules come from high-priority explicit directives that are still active, and from notes you wrote by hand. Learned notes are never proposed.

Requirements: `OMC_INSTRUCTIONS=1`, this repository's project memory (`project-memory.json`, readable; without it both commands exit 2), a repository with an `origin` remote, and `gh` logged in with rights to push a branch and open a PR. `plan` reads the branch and the closed PRs too, so it needs `origin` and `gh` as well. Without the switch every command exits 2.

## Steps

1. `omc instructions plan [--target AGENTS.md|CLAUDE.md]` prints the change to the instruction file. It writes no instruction file, but it fetches `omc/instructions`, reads the closed PRs, and refreshes the decisions file of this repository (`.omc/instructions-decisions-<hash>.json`) when a decline changed. Read the `+` and `-` lines before going on.
2. `omc instructions propose [--target ...]` pushes `omc/instructions` as the bot, with the trailer `OMC-Instructions: plan <base sha>`, and opens the PR or refreshes its body. Its push names the sha of `omc/instructions` that it read, so a commit someone pushed meanwhile makes the push fail instead of being overwritten.
3. Review the PR as described in `references/review-rules.md`.
4. Once per repository, `omc instructions install-workflow` writes `.github/workflows/omc-instructions-closed.yml`. It records the rules a person declined by closing the PR. Commit that file yourself.

Exit codes: 0 done (nothing to change included), 2 wrong request or configuration, 3 the instruction file cannot be edited safely (over 256 KiB, not UTF-8, or it holds a private key block), 1 anything else. Fix a file that exits 3 by hand; omc never rewrites it.

`node <omc-repo>/scripts/probe-instructions-gh.mjs` reads the PRs of the branch with gh and checks the JSON shapes that omc parses. It writes nothing.

## Weekly rhythm

Run steps 1 and 2 once a week. Two ways:

- `/loop 7d` with this skill. Loops expire after 30 days, so renew them.
- A systemd or cron timer that runs `OMC_INSTRUCTIONS=1 omc instructions propose` in the repository. It needs a logged-in `gh`.

## Rules

- Never paste a token into a rule. Tokens are masked in the output, but the rule is still wrong.
- The rules block is rewritten only from project memory that holds at least one directive (active or expired) or one manual note. When the instruction file has text in its block and memory holds neither, `plan` and `propose` exit 2 and change nothing, and `propose` pushes nothing. To keep those rules, add a directive or a manual note to project memory. To drop them on purpose, delete the block by hand. An expired directive still counts, so its rules leave the block as it expires.
- A person's commit on the branch makes omc leave the branch alone while its PR is open; the PR gets one comment. After the PR is closed or merged (by merge commit, squash or rebase), the next `propose` starts a fresh branch from the base and replaces `omc/instructions` on origin; no branch deletion is needed.
- The closed-PR workflow runs on the `pull_request` `closed` event. As far as GitHub documents it, a PR closed with a merge conflict does not start a workflow run, so no decline is recorded for it and the next `plan` proposes the same rules again. This was not verified on a live repository. To decline such a rule, delete its line from the PR branch by hand: a deleted line counts as a decline.
