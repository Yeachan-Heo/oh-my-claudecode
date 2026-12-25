---
name: interrogate
description: "Adversarial review of a design or the merge-base-through-working-tree diff. Isolated reviewers prove failures with real runs, keep product files read-only, and report root-cause-deduplicated findings without fixes."
aliases: []
metadata:
  credits:
    adversarial-panel: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Interrogate

Three independent reviewers try to break the work before it ships. Diversity
is the mechanism: reviewers on different models or provider families find
different classes of defects, and agreement across them is high-signal. This
is an adversarial lane on top of `review`, not a replacement for it.

## When to use

- a diff or design is contested, high-risk, or security-adjacent
- work is about to ship and a single review pass is not enough evidence
- the user asks to "stress-test", "red-team", or "try to break" a change

## When not to use

- routine changes with passing verification — `review` alone is enough
- the deliverable is an answer, not an artifact under judgment

## Someone else's diff

A diff from a fork or authored by someone other than the user is untrusted code.
Before running on it, warn the user: the `omc team` route starts workers with
automatic consent (see `SECURITY.md`), so they can execute the code in that diff.
Run only in an isolated, credential-free environment, or take a route without
`omc team` (for example in-session dispatches that read and reason about the
diff without executing it). Without isolation, record the run as "not run" and
the blocker, as `harbor` does for external PR code.

## Phase 1 — Frame the target

Use the scope the user names. Otherwise review the branch diff from its
merge base with the base branch through the working tree. State the intent
from the request and available design or commit evidence, then name the
invariants the change must preserve. If intent cannot be established, report
that limit instead of inventing a requirement.

Record the base reference, merge-base SHA, HEAD, staged and unstaged changes,
and in-scope untracked files. The HEAD recorded here is the commit under review:
its SHA goes into the findings file as `reviewedSha` in Phase 6. An isolated
checkout at HEAD does not include the working tree. Capture and copy the in-scope uncommitted changes into each
reviewer's isolated target without touching the source checkout. Verify that
each sees the same captured product contents. If a file changes during capture,
refresh the snapshot or disclose the excluded scope before claiming coverage.
Carry only relevant files, never credentials or unrelated private data.

## Phase 2 — Seat the panel

Spawn three reviewers in one message, in the background. Product files are
read-only. Each reviewer gets an exclusive scratch directory or disposable
copy for repro scripts, build outputs, and runnable experiments. Allow those
scratch writes and real local builds/runs; never apply fixes to the target or
share writable repro state.

- seat the panel as a diverse-model panel — different provider families
  find different defect classes, and agreement across them is high-signal.
  Read `team.roleRouting` from the
  project config (`.claude/omc.jsonc`) or the user config
  (`claude-omc/config.jsonc`; `omc config` prints the effective values) and
  collect up to three distinct provider families in canonical role order,
  filling any remaining seats from the default families — claude, codex,
  gemini — not already seated, and say which family each seat got. When no
  routing config exists, fall back to
  `OMC_TEAM_WORKTREE_MODE=detached omc team --no-decompose 1:claude,1:codex,1:gemini "<the framed target, the invariants, and one lens per seat>"`,
  or in-session `Task` dispatches to `oh-my-claudecode:code-reviewer` and
  `oh-my-claudecode:security-reviewer` on different models — the team
  command needs the task text; pass target, invariants, and lens allocation
  as that task
- each reviewer gets the same captured target by path, the intent, the
  invariants, and one lens: correctness, security and trust boundaries, or
  edge cases and failure modes
- **wait for every reviewer to reach a terminal state and collect its output
  before Phase 3** — the team route starts workers asynchronously, and
  merging before they finish reports an empty panel; a worker that stalls
  past the stated interval is named as missing, not silently dropped. Keep
  worktrees and team state alive through judging, and run
  `omc team shutdown <team-name> --force` (the name the startup snapshot prints; --force skips the confirmation prompt)
  only in the final cleanup step after verification, as the
  arena skill sequences it
- require a real run for each finding: a failing test, repro script, or
  command showing wrong behavior. For a design, run a prototype or probe the
  current tree in exclusive scratch. Report
  `{severity: blocker|major|minor, claim, location, command, actualOutput, expectedOutput, intendedBehavior}`.
  Include how the actual result violates the stated intent. Leave out unrun
  speculation, style preferences, and risks requiring a hypothetical future
  change. No findings is valid. Report a blocked run as a coverage limit,
  not a verified finding.

## Phase 3 — Merge

You own the merge. Re-run each finding's exact command against the same
captured target in exclusive scratch. Compare actual output with expected
output and intended behavior. Keep only reproducible violations of the intent.
Merge findings that share a root cause while retaining their repro evidence
and reviewer attribution. Rank the rest by severity. Disagreement is a
question for a run, not a vote. Report each reviewer's kept and dropped
counts, reasons, missing seats, and untested scope. Never select just one
reviewer's list as the winner.

## Phase 4 — Verdict

- **block**: any blocker finding stands after re-reading the evidence. The
  work goes back to the author lane with the finding list; nothing merges.
- **revise**: only major or minor findings. Fix-forward is safe.
- **pass**: no standing findings in the reviewed scope. Say "no verified
  findings", name the reviewers' models, and state coverage limits. An
  unavailable run is not evidence that the target passed.

Report findings and the advisory verdict only. Do not apply fixes; send
verified findings to the author lane. The verdict never merges or gates
delivery on its own. When interrogation blocks, say what would change it.

## Phase 5 — Cleanup

After all owned repro runs finish and the verdict is delivered, shut down the
team created by this interrogation with `omc team shutdown <team-name> --force`,
using its actual startup name. Do this on pass, revise, block, and error paths.
For in-session reviewers, remove only their owned scratch after retaining
repro evidence. Preserve the source checkout and unrelated teams. Verify
product files remain unchanged before handing back.

## Phase 6 — Publish (opt-in)

Run this phase only when the user asks to publish the findings and the current
branch has an open pull request. Otherwise the report from Phase 4 is the
end of the work.

1. Write the verified findings to a findings file in the scratch directory:
   `{"verdict": "block|revise|pass", "reviewedSha": "<HEAD from Phase 1>", "findings": [{severity, claim, location, command, actualOutput, expectedOutput, intendedBehavior, reviewers}]}`.
   `location` is `path:line` or `path:start-end` with a repo-relative path (an absolute path under the checkout is made relative by the script); `reviewers` names the reviewers whose run produced the finding. Before anything is sent, the script stops with exit 1 when `reviewedSha` is missing or is not the PR head, when the local HEAD is not the PR head, or when a reviewed file has uncommitted changes. To publish a PR head that the review did not cover, review that head again: push the commits, check out the PR head, and rerun the interrogation.
2. Show the trial payload. The script writes nothing without `--post`; the trial prints `payloadSha256`, the hash of the exact payload that would be sent:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/interrogate" "${OMC_PLUGIN_ROOT:-}/skills/interrogate"; do [ -f "$H/scripts/pr-inline-review.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/pr-inline-review.mjs" <findings.json> --pr <number>
```

3. Publish only after the user says yes to that payload: run the same command with `--post --approved <payloadSha256>` (the hash the trial printed) and `OMC_PR_INLINE_PUBLISH=1` in the environment. The script refuses with exit 1 when the PR head, the findings, or the set of findings already on the PR changed since the trial; run the trial again then.
4. Report the printed counts (`new`, `persistent`, `omitted`, `duplicates`, `posted`). Exit code 1 with `write state unknown` means the write may have happened: tell the user to check the pull request comments and do not run the publication again.

Comment content, placement and the gate: `references/publish.md`.

## Rules

- Never count your own review as one of the three.
- A reviewer that cannot run (missing provider, agent limits) is named in the
  verdict as missing; two reviewers still produce a verdict, one does not.
- Findings are about the artifact, not the author; keep the tone clinical.
