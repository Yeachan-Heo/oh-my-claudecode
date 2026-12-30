---
name: map
description: The yard's skill map in delivery-loop order. Use when you know the job but not its owner. Help questions return a grounded suggestion; explicit work requests route to the owning skill.
argument-hint: "[what are you trying to do]"
disable-model-invocation: true
---

# Map

You know something needs doing; you do not know which skill owns it. Find the job below. For a help question, read the relevant skill and return a grounded suggested prompt and source pointer. This help turn ends there. An explicit request to do the work may route to a model-invocable skill or, for an on-demand skill in `skill-router`'s catalog, through `skill-router`; deliberately manual-only routes give the user its slash command. Each routed skill owns its procedure.

## Explicit bundled recipes

For a turn mentioning `--playbook`, resolve and run the bundled helper from this skill's installed directory: use `node "${CLAUDE_SKILL_DIR}/select.mjs"` when that helper exists, otherwise fall back to the first existing helper among `node "${CLAUDE_PLUGIN_ROOT}/skills/map/select.mjs"`, `node "${OMC_PLUGIN_ROOT}/skills/map/select.mjs"`, and `node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/map/select.mjs"` (the standalone install copies `select.mjs` beside this `SKILL.md`). Pass JSON on stdin (never interpolate user text into shell code). Supply "invocation" (the literal `/oh-my-claudecode:map` plus raw arguments, preserving quotes and escapes), "intent" ("help" by default, "work" only for an explicit work request), and "owner" only if the user specified a required owner. On error stop and explain; if unavailable, do not dispatch. A null selection means ordinary map routing without a recipe. For a selection, read "resource" relative to the plugin root, or `playbooks/<id>.md` relative to this skill directory in a standalone install. A null "dispatch" means explain only. Otherwise use the Skill tool once with the returned "dispatch.skill" and "dispatch.args", subject to the permission checks below.

For `--playbook <id>`, read [the bundled catalog](playbooks/index.json), then the selected recipe under `playbooks/`. The catalog owns the allowed IDs and native owners. Match exactly one ID and forward it with the task to that owner. Reject unknown, repeated, missing, or owner-incompatible selections; treat quoted examples, escaped flags, and text after an unquoted `--` as task data. A recipe is additional instructions, not proof that work ran or permission to start a mode, publish, merge, delete, install, or spend an evaluation budget.

Read the selected recipe before following it. When a recipe names an on-demand skill (one in `skill-router`'s catalog), load it through `skill-router` rather than calling the Skill tool directly. Report its named unavailable-host requirements rather than substituting a fake implementation. The map can explain a recipe without invoking its owner. Explicit execution still follows the owner's approval and permission boundaries.

## The delivery loop

| You are here | Skill |
|---|---|
| External work arrived (issues, PRs, reports) | `harbor`; run `/oh-my-claudecode:harbor` manually |
| A non-engineer handed you a chat log as requirements | `intent`; run `/oh-my-claudecode:intent` manually |
| The destination is foggy — the first three decisions cannot be stated yet | `ask-navigator`; run `/oh-my-claudecode:ask-navigator` manually |
| Vague idea; questions must come before anything else | `deep-interview` |
| Requirements are clear; you need a plan | `plan` (multi-perspective consensus: `ralplan`) |
| Approved plan; decompose and ship end to end with human checkpoints | `launch`; run `/oh-my-claudecode:launch` manually |
| One task; persistence until verified complete | `ralph` |
| Hands-off idea-to-code | `autopilot` |
| Work needs coordinated parallel workers | `team` |
| One approved task carried through verified code | `execute` |
| One attempt risks locking in the wrong shape | `arena`; manual: `/oh-my-claudecode:arena` |
| Code crosses a function boundary; designs should compete first | `architect`; manual: `/oh-my-claudecode:architect` |
| Finished work needs attack before it ships | `interrogate`; manual: `/oh-my-claudecode:interrogate` |
| A design question prose cannot settle | `loft` |
| Finished work needs judgment | `review` |
| Something claims to be done | `verify` |
| Work is landing as a PR | `pr`; manual: `/oh-my-claudecode:pr` |
| An open PR needs driving to merge-ready | [readiness loop](#drive-a-pr-to-merge-ready) |
| The run taught the environment something | `refit`; run `/oh-my-claudecode:refit` manually |

## On-ramps (off the main loop)

| Job | Skill |
|---|---|
| A bug needs its root cause | `debug`; competing-hypothesis tracing: `trace`; manual: `/oh-my-claudecode:trace` |
| The question is why the code is this way | `why`; manual: `/oh-my-claudecode:why` |
| A subsystem needs explaining | `how`; as a lesson: `teach`; manual: `/oh-my-claudecode:how`, `/oh-my-claudecode:teach` |
| A risky change needs its blast radius mapped | `blast-radius`; manual: `/oh-my-claudecode:blast-radius` |
| A two-sided decision needs models from different labs to argue both sides | `debate` — run `/oh-my-claudecode:debate` manually |
| The same agent mistake keeps recurring | `correct`; manual: `/oh-my-claudecode:correct` |
| Long autonomous work needs an audit trail | `show-me-your-work`; manual: `/oh-my-claudecode:show-me-your-work` |
| No bundled skill fits the task shape | `figure-it-out` (designs one, validated against anchors); manual: `/oh-my-claudecode:figure-it-out` |
| A property tests cannot reach needs formal proof | `create-formal-verification-skill`; drifted spec: `maintain-formal-verification-skill`; manual: `/oh-my-claudecode:create-formal-verification-skill`, `/oh-my-claudecode:maintain-formal-verification-skill` |
| A flow or protocol bug shows up as a path through states | `statechart`; manual: `/oh-my-claudecode:statechart` |
| The repo needs its own verification commands recorded | `create-verification-skill`; drifted commands: `maintain-verification-skill`; manual: `/oh-my-claudecode:create-verification-skill`, `/oh-my-claudecode:maintain-verification-skill` |
| Roles should run on chosen models | `models`; manual: `/oh-my-claudecode:models` |
| Tests should drive the implementation | `tdd` |
| A test lane is redundant, weak, or unbreakable and needs pruning | `test-audit`; run `/oh-my-claudecode:test-audit` manually |
| The codebase is getting harder to change | `architecture-survey`; run `/oh-my-claudecode:architecture-survey` manually |
| Runnable behavior needs hostile end-to-end QA before it ships | `adversarial-qa`; run `/oh-my-claudecode:adversarial-qa` manually |
| The repo has accumulated debt and needs a ranked, cited audit | `tech-debt-audit`; run `/oh-my-claudecode:tech-debt-audit` manually |
| Code or exports nothing consumes is piling up | `find-simplifications` (maintainer-only: it targets this repository's dev branch); run `/oh-my-claudecode:find-simplifications` manually |
| The repo needs a sweep for defects provable from its own code | `repo-hygiene`; the CI example workflow runs `/oh-my-claudecode:repo-hygiene` (no local mode) |
| A reference agent's behavior must be reproduced or compared | `agent-reproduce-feature` (capture), then `agent-reproduce-align` (parity); run `/oh-my-claudecode:agent-reproduce-feature` and `/oh-my-claudecode:agent-reproduce-align` manually |
| An unfamiliar repo must be read in full before work starts | `learn-codebase` — run `/oh-my-claudecode:learn-codebase` manually |
| Docs went stale after a change shipped | `doc-sync`; run `/oh-my-claudecode:doc-sync` manually |
| Open issues or PRs pile up on one defect and need plan masters | `plan-clusters`; run `/oh-my-claudecode:plan-clusters` manually |
| Features need a function-level map and duplicated concerns found before a refactor | `pathfinder`; run `/oh-my-claudecode:pathfinder` manually |
| Docs may disagree with the code | `docs-audit`; run `/oh-my-claudecode:docs-audit` manually |
| A repo needs a reference wiki with architecture and Mermaid diagrams | `code-wiki`; run `/oh-my-claudecode:code-wiki` manually |
| AI-generated slop needs cleanup | `ai-slop-cleaner` |
| A structural refactor needs a code map, test assessment, and checked steps | `refactor`; run `/oh-my-claudecode:refactor` manually |
| Cross-project status, a periodic report, or a correction to owed work | `manager` (manual: `/oh-my-claudecode:manager`) |
| A measured number needs vetting before it is reported or acted on | `benchmark-checklist`; manual: `/oh-my-claudecode:benchmark-checklist` |
| A draft needs point-and-fix rounds scored per criterion against a rubric profile | `refine` — run `/oh-my-claudecode:refine` manually |
| A delegated brief needs cross-cutting judgment guardrails | `principles`; manual: `/oh-my-claudecode:principles` |
| A prompt the model reads needs rewriting, or a tool description needs measuring | `prompt-craft`; run `/oh-my-claudecode:prompt-craft` manually |
| An open question needs grounded answers | `research`; external docs: `external-context`; manual: `/oh-my-claudecode:external-context` |
| Knowledge should compound across sessions | `wiki`; durable project memory: `remember`; manual: `/oh-my-claudecode:remember` |
| A decision has several viable approaches | `one-three-one` — run `/oh-my-claudecode:one-three-one` manually |
| A recurring autonomous improvement loop | `self-improve`; durable goal ledger: `ultragoal`; manual: `/oh-my-claudecode:self-improve` |
| A session needs reorientation across its pivots and outcomes | `session-flow` — run `/oh-my-claudecode:session-flow` manually |
| Visual work needs verdicts or diagrams | `visual-verdict`; `diagram`; manual: `/oh-my-claudecode:diagram`, `/oh-my-claudecode:visual-verdict` |
| A project's design needs an audit against a fixed rubric | `design-audit`; run `/oh-my-claudecode:design-audit` manually |
| Work touches a Figma file or Figma design | `figma` — run `/oh-my-claudecode:figma` manually |

## Utilities

| Job | Skill |
|---|---|
| Install, diagnose, configure | `omc-setup`; `omc-doctor`; `configure-notifications`; manual: `/oh-my-claudecode:configure-notifications`, `/oh-my-claudecode:omc-doctor`, `/oh-my-claudecode:omc-setup` |
| Manage skills themselves | `skill` (local); `skillify` (extract from session); manual: `/oh-my-claudecode:skill`, `/oh-my-claudecode:skillify` |
| A change needs its companion files in the same PR | `co-change`; run `/oh-my-claudecode:co-change` manually |
| Inspect orchestration state | `trace` (also the tracing lane); `graph` (DAG runtime); manual: `/oh-my-claudecode:graph`, `/oh-my-claudecode:trace` |
| Cancel a mode | `cancel` |
| CI is red on a PR you own | `fix-ci`; review threads: `get-pr-comments`; conflicts: `fix-merge-conflicts`; manual: `/oh-my-claudecode:fix-ci`, `/oh-my-claudecode:fix-merge-conflicts`, `/oh-my-claudecode:get-pr-comments` |
| The user missed the session | `ketchup`; as a subtitled video: `ketchup-video`; after a break or crash: `recall`; manual: `/oh-my-claudecode:ketchup`, `/oh-my-claudecode:ketchup-video`, `/oh-my-claudecode:recall` |
| A brief is vague | `sharpen`; playback before starting: `in-your-own-words`; manual: `/oh-my-claudecode:in-your-own-words`, `/oh-my-claudecode:sharpen` |
| A reply was too dense | `bro`; manual: `/oh-my-claudecode:bro` |
| An API needs review against its rules | `api-design` — run `/oh-my-claudecode:api-design` manually; types, boundaries and state: `architect`; manual: `/oh-my-claudecode:architect` |
| User-facing strings need a clarity review | `string-review` — run `/oh-my-claudecode:string-review` manually |
| Shipping prose needs the standard | `technical-writing`; TS type discipline: `typescript-best-practices`; manual: `/oh-my-claudecode:technical-writing`, `/oh-my-claudecode:typescript-best-practices` |
| A prompt, skill or spec must shrink for a model reader without losing rules | `compress-file` (manual: `/oh-my-claudecode:compress-file`) |
| The period's authored work needs summarizing | `what-did-i-get-done`; manual: `/oh-my-claudecode:what-did-i-get-done` |
| Reference pages need their pattern and structure taken apart | `content-anatomy` (manual: `/oh-my-claudecode:content-anatomy`) |
| The owner's own asks across sessions need a goal map or a request progress ledger | `owner-goals` (manual: `/oh-my-claudecode:owner-goals`) |
| The project's history needs a narrative report, weekly chapters or a local year review | `project-journey` (manual: `/oh-my-claudecode:project-journey`) |
| A queue must land as one stacked PR chain | `stacked-delivery`; each PR's repairs: [readiness loop](#drive-a-pr-to-merge-ready); manual: `/oh-my-claudecode:stacked-delivery` |
| A measured target needs climbing over multiple rounds | `hillclimb`; manual: `/oh-my-claudecode:hillclimb` |
| A hook must be written or its misfire debugged | `hook-author` — run `/oh-my-claudecode:hook-author` manually |
| A long session's lessons should be banked as skill edits | `reflect`; extraction: `skillify`; manual: `/oh-my-claudecode:reflect`, `/oh-my-claudecode:skillify` |
| A cross-project personal behavior profile is wanted | `personal-mode`; single facts: `remember`; manual: `/oh-my-claudecode:personal-mode`, `/oh-my-claudecode:remember` |
| Multi-session work in a repo with `.beads/` needs persistent tasks | `beads` — run `/oh-my-claudecode:beads` manually |
| A published release needs watching for 24 hours | `release-watch` — run `/oh-my-claudecode:release-watch` manually |
| The user asks what was on screen or heard earlier | `screenpipe`; a note to keep: `remember`; run `/oh-my-claudecode:screenpipe` manually; manual: `/oh-my-claudecode:remember` |
| Several PRs in several repositories need one inventory and change watch | `pr-program` — run `/oh-my-claudecode:pr-program` manually |
| A source query needs routing, evidence cards or an ops brief | `connectors` — manual only: run `/oh-my-claudecode:connectors` manually, needs `OMC_CONNECTORS=1` |

## Drive a PR to merge-ready

For one open PR. Explicit steps only: no polling, no watcher, no merge, no rebase, no force-push, no review approval, no draft-to-ready switch.

1. Read the gates. Set `$root` to the installed package root. Keep the observation in a file outside the repo and delete it when the run ends:
   ```sh
   obs=$(mktemp "${TMPDIR:-/tmp}/omc-watch-pr.XXXXXX")
   node "$root/dist/features/watch-pr/capture-cli.js" --repo OWNER/REPO --pr N > "$obs"
   node "$root/dist/features/watch-pr/cli.js" --status-only --input "$obs"
   ```
   A source checkout runs `node --import tsx` on `src/features/watch-pr/capture-cli.ts` and `cli.ts` with the same arguments. If capture exits nonzero, stop: report the reason and detail fields from `$obs`; do not run status. Status exit codes: 0 clear, 2 conflicts, 3 unresolved threads, 4 CI blockers, 5 waiting, 6 other gates, 7 query failure, 1 invalid input. A nonzero exit is not readiness.
2. Check that the checkout sits on the observed head. Then take the first step that matches, in this order. Snapshots are the PR rows in `$obs`.
   - Conflict (exit 2, or mergeable CONFLICTING): load `fix-merge-conflicts` through `skill-router`, merge commit only.
   - BEHIND (a snapshot with `mergeStateStatus` BEHIND, even when status exits 3): merge the base branch into the own branch with a merge commit. A conflict in that merge is a conflict step. Status reports BEHIND only after threads, so read the snapshot.
   - Threads not yet fixed in this run (exit 3): load `get-pr-comments` through `skill-router` to triage, then `execute` makes the fix. Replies and resolutions need the owner's consent.
   - CI (exit 4, or a snapshot check in fail or `cancel`): load `fix-ci` through `skill-router`.
3. After each fix, commit what the fix left uncommitted and `git push` the PR's own branch; never `--force`. A refused push: stop and report. Under `OMC_FLEET=1`, record each conflict or thread lane that ran: `omc fleet record --repo HOST/OWNER/REPO --pr N --round K --verdict progress|blocked|failed`, K as `fix-ci` (loaded through `skill-router`) defines it. CI lanes are recorded by `fix-ci`. Then read the gates again; never act on an earlier observation.
4. A thread this run fixed and pushed, still open only for its close, goes into the report and does not hold CI. Then read CI from the snapshot: pending or unavailable checks wait; a failed check is a CI step.
5. Stop and report the head, verdict, and blockers when:
   - clear: merge-ready; the human decides the merge;
   - exit 5: waiting; no retry;
   - exit 7 with `failure.kind` set to checks-unavailable right after your own push: report waiting for checks; no retry. Any other exit 7: report `failure.detail`;
   - exit 6 with no BEHIND left: missing approval or changes requested; never approve;
   - a conflict on a branch you do not own;
   - a blocker that one fix did not clear;
   - a draft: marking it ready needs the user's acceptance.

## Rules

- Help questions return a suggested prompt and source pointer without starting the suggested workflow. Explicit execution requests route to one appropriate Skill-tool call when model invocation is supported. For a manual-only route, show its slash command.
- When two rows both fit, the delivery loop above is the tiebreak: earlier legs come first.
- Phase boundaries (continue / re-enter from disk / hand off / compact) are defined in `launch`'s Context hygiene — the map does not restate them.
- A job matching no row is itself information: say so plainly rather than picking the nearest-sounding skill.

<!-- omc-native-guidance:playbooks:start -->
## Bundled playbooks
Catalog: `playbooks/index.json` relative to this skill directory.
- `--playbook authoring-a-skill`: read `playbooks/authoring-a-skill.md` (native owner `skill`).
- `--playbook autonomous-run`: read `playbooks/autonomous-run.md` (native owner `ralph`).
- `--playbook autopilot-full`: read `playbooks/autopilot-full.md` (native owner `autopilot`).
- `--playbook autopilot-stack`: read `playbooks/autopilot-stack.md` (native owner `stacked-delivery`).
- `--playbook babysit`: read `playbooks/babysit.md` (native owner `babysit`).
- `--playbook bug-fix`: read `playbooks/bug-fix.md` (native owner `debug`).
- `--playbook eval`: read `playbooks/eval.md` (native owner `arena`).
- `--playbook feature`: read `playbooks/feature.md` (native owner `execute`).
- `--playbook hillclimb`: read `playbooks/hillclimb.md` (native owner `hillclimb`).
- `--playbook investigation`: read `playbooks/investigation.md` (native owner `research`).
- `--playbook multi-phase-plan`: read `playbooks/multi-phase-plan.md` (native owner `plan`).
- `--playbook opening-a-pr`: read `playbooks/opening-a-pr.md` (native owner `pr`).
- `--playbook pause-safely`: read `playbooks/pause-safely.md` (native owner `cancel`).
- `--playbook perf-issue`: read `playbooks/perf-issue.md` (native owner `debug`).
- `--playbook prototype`: read `playbooks/prototype.md` (native owner `architect`).
- `--playbook refactoring`: read `playbooks/refactoring.md` (native owner `execute`).
- `--playbook runtime-forensics`: read `playbooks/runtime-forensics.md` (native owner `debug`).
- `--playbook session-pickup`: read `playbooks/session-pickup.md` (native owner `recall`).
- `--playbook shipping`: read `playbooks/shipping.md` (native owner `stacked-delivery`).
- `--playbook trace-forensics`: read `playbooks/trace-forensics.md` (native owner `trace`).
- `--playbook visual-parity`: read `playbooks/visual-parity.md` (native owner `visual-verdict`).
- `--playbook worktree-cleanup`: read `playbooks/worktree-cleanup.md` (native owner `project-session-manager`).
Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.
Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.
Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.
<!-- omc-native-guidance:playbooks:end -->
