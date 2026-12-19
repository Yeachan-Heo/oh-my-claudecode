---
name: arena
description: "Run parallel candidates at one brief and synthesize one artifact: isolated fan-out, rubric-first selection, an available judge from another vendor than the parent, and attributed grafts. Explicit opt-in only."
aliases: []
metadata:
  credits:
    arena-workflow: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Arena

N parallel candidates attack the same brief; the best artifact is picked
criterion by criterion and strengthened by grafting. Diversity of candidates
is the mechanism: agreement across independent attempts is high-signal, and
divergence exposes what the brief under-specified.

## When to use

- a design or implementation has more than one defensible shape, and the
  first attempt would lock in the wrong one
- judgment-sensitive work: a migration strategy, an API surface, a data
  structure choice, a subtle algorithm
- the user asks for a bakeoff, a comparison of approaches, or "try a few
  ways and pick"

## When not to use

- mechanical edits, contained one-file changes, or work with an obvious
  single answer — run `execute` instead
- research questions whose deliverable is an answer, not an artifact — run
  `research`

## Phase A — Frame

Every candidate gets the same brief, so the brief is the contract.

1. State the artifact each candidate produces.
2. Derive the rubric: 3-6 concrete, gradeable criteria for this task. The
   rubric is the picker's tool in Phase D; candidates never see it.
3. Pick the runtime:
   - **In-session**: parallel `Task` dispatches to `oh-my-claudecode:executor`,
     one per candidate, each given its own output location.
   - **Multi-provider**: seat candidates for model diversity — read
     `team.roleRouting` from the project config (`.claude/omc.jsonc`) or the
     user config (`claude-omc/config.jsonc`; `omc config` prints the
     effective values), collect up to three distinct provider families in
     canonical role order, and fill remaining seats from the default
     families — claude, codex, gemini — not already seated; with no routing
     config, use
     `OMC_TEAM_WORKTREE_MODE=detached omc team --no-decompose 1:claude,1:codex,1:gemini "<brief>"`.
     Worktree isolation must be on — an unset mode resolves to `disabled`
     and all candidates would share one checkout — and `--no-decompose`
     keeps every candidate on the same brief instead of splitting a
     multi-point brief across workers (one writer per worktree).
   Use diverse models when the work is judgment-sensitive; the same model N
   times when it is generation-bound.
4. Give each candidate an exclusive output location — a git worktree when
   possible, otherwise a scratch directory. Candidates must not share
   writable state.
   After starting a multi-provider team, wait for every worker to reach a
   terminal state and collect its artifact. Keep the worktrees alive through
   judging and grafting; run team shutdown/cleanup only in the final cleanup
   step after verification.

The `verification: parent` marker is not used here: each candidate owns its worktree or scratch directory, so each candidate runs its own checks.

## Phase B — Fan out

Spawn all candidates in one message, in the background, each with the brief,
its output location, and instructions to return the artifact plus a short
rationale naming the alternatives it considered and rejected. Set the run's
candidate count, time/spend limit, and replacement limit before dispatch.
Default to at most one replacement per empty seat and no more than the
original candidate count in replacements. Use only already-supported models.
A rejected dispatch or empty artifact is a named dropout, not an invitation
to retry indefinitely or acquire access. Proceed with the completed
candidates when the limit is reached. With fewer than two artifacts, disclose
reduced comparison strength; one artifact is a single attempt, not a bakeoff.

## Phase C — Cross-judge

After candidates finish, use one read-only judge from a vendor other than
the parent's vendor. Eligibility is relative to the parent, not to every
candidate: a judge may share a candidate's vendor. Fable and Opus are both
Anthropic, so they do not cross that vendor boundary. A CLI provider name is
not itself evidence of the model's vendor. Check supported, already-authorized
judge options and try each eligible option at most once within the run limit.
If the parent vendor is unknown, disclose that the check could not run.

When no eligible cross-vendor judge is available, skip the judge and state
why. An all-Anthropic pool with an Anthropic parent has no cross-vendor judge.
Do not silently relabel a same-vendor fallback, install a provider, request
credentials, or acquire access. The judge sees the rubric and path-labeled
candidates, scores each criterion, and recommends a base while you read.

## Phase D — Pick

Read every candidate end to end. Score each against the rubric criterion by
criterion, not on holistic feel, and compare with the cross-judge when
Phase C ran one. Agreement
on the base confirms the pick; disagreement means one of you is biased or the
rubric is ambiguous — read both rationales before deciding. Tie-break toward
the smaller API and the cleaner boundary (`minimal-code-discipline`).

## Phase E — Graft

Walk each losing candidate once more for what is worth porting — usually one
or two things, not most of it. Fold grafts in by hand so the result stays
coherent under one mental model. Candidates that converge on one shape are
strong agreement: note it and ship the consensus shape. Candidates that
wildly diverge mean Phase A was under-specified: reframe and rerun rather
than averaging the divergence.

## Phase F — Verify

Verify the synthesized artifact under the `verify` skill protocol — real
command output, fresh evidence. A problem the arena missed means either the
rubric was wrong (reframe and rerun) or a graft was missed (back to Phase E).
Do not paper over it.

## Output and cleanup

Deliver one synthesized artifact and a short synthesis note. Name the
selected base and why, the judge result or skip reason, each graft's source
candidate, rejected alternatives and reasons, convergence, dropouts and
replacement attempts, reduced comparison strength, and fresh verification
results. No candidates means no artifact, not a successful arena.

Keep candidate worktrees available through judging, grafting, and verification.
Then shut down the team created by this run and clean only its owned resources,
on success and error paths alike. Preserve the user's checkout and evidence
needed to reproduce the result.

## Rules

- Never a default gate: arena runs only when explicitly invoked.
- The lead session owns the result; candidate and judge outputs are inputs,
  not verdicts.
- A later `review` judges the synthesized artifact, not the candidates.

<!-- omc-native-guidance:playbooks:start -->
## Bundled playbooks
Catalog: `../map/playbooks/index.json` relative to this skill directory.
- `--playbook eval`: read `../map/playbooks/eval.md` (native owner `arena`).
Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.
Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.
Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.
<!-- omc-native-guidance:playbooks:end -->
