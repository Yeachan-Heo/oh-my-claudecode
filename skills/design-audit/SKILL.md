---
name: design-audit
description: Audit an existing design against Dieter Rams' ten principles with evidence-cited scores and a mechanical NEW, REFINE or REDESIGN verdict, then hand off a plan prompt. Manual entrypoint for a design review of a project's UI or product surface.
short_description: Design audit against ten Rams principles with a mechanical verdict
argument-hint: "[surface, component or path to audit]"
level: 3
disable-model-invocation: true
---

# Design Audit

## Do not use for

- Routine UI code review: use `/oh-my-claudecode:review`.
- Comparing one screenshot with a reference image: use `visual-verdict`.
- Ideation with no existing artifact: use `/oh-my-claudecode:plan` directly, or `loft` to shape a throwaway answer first.

You are the orchestrator. You scope the audit, collect evidence through subagents, score the ten principles yourself, read the verdict off the script, and write the handoff. You do not write implementation code, and you do not change the design.

## Artifacts

All artifacts go in `.omc/design-audit/<YYYY-MM-DD>/` in the project being audited:

- `00-scope.md`: what is audited (path, URL, component), the primary user and task, constraints, reference designs.
- `01-evidence.md`: evidence per principle, consolidated from the subagent reports.
- `02-scorecard.json`: the scorecard the verdict script reads (format below).
- `02-scorecard.md`: one justification line per principle, and the total.
- `03-verdict.md`: the verdict the script printed, in one sentence, with the top three to five moves.
- `04-handoff-prompt.md`: one fenced plan prompt for the verdict.

## Phase 0: Scope lock

Write `00-scope.md` from the request. If the design does not exist yet, skip Phases 1 and 2: write `02-scorecard.json` with `"designExists": false`, `"scores": {}` and `"evidence": {}`, and go straight to Phase 3. The script prints verdict NEW with `total: null`.

## Phase 1: Evidence

Fan out in parallel:

- `oh-my-claudecode:explore` gathers structural evidence: interactive element counts, nesting depth, repeated patterns, dead props, with file:line for each count.
- `oh-my-claudecode:designer` gathers visual evidence from source tokens and components, or from a running surface: spacing and type scales, colour count, lowest contrast, which states exist (empty, loading, error, success, focus, disabled).
- `oh-my-claudecode:analyst` gathers copy and honesty evidence: every user-facing string with file:line, the primary task steps, inflated claims, dark patterns, and label-to-behaviour mismatches.
- `oh-my-claudecode:explore` gathers weight and friction evidence for principles 8 and 9: initial JavaScript bytes, request count, reduced-motion gating, dark mode, and autoplaying media. A number that cannot be measured is reported as a known gap, not estimated.

Subagents collect facts only and never score. The field list each one returns is in `references/subagent-field-contracts.md`. Reject any finding without a source citation and redeploy that subagent. Write the consolidated `01-evidence.md`.

## Phase 2: Scorecard

You score the ten principles yourself, 0 to 3 each, using `references/rubric.md`. Score the worst instance on the surface. When uncertain between two scores, take the lower one. Every principle needs at least one evidence text: a file:line, a screenshot region, a copy excerpt or a measured value.

Write `02-scorecard.json`:

```json
{
  "designExists": true,
  "scores": {"1": 2, "2": 3, "3": 2, "4": 1, "5": 2, "6": 3, "7": 2, "8": 1, "9": 2, "10": 2},
  "evidence": {"1": "src/ui/Button.tsx:12 uses the stock system style", "2": "...", "...": "...", "10": "..."}
}
```

The example is abbreviated: both objects need all ten keys, `"1"` to `"10"`, and no others.

## Phase 3: Verdict

Run the verdict script. It checks the scorecard and prints the verdict; it exits 1 and names the principle when the scorecard is invalid. Fix the scorecard and run it again.

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/design-audit" "${OMC_PLUGIN_ROOT:-}/skills/design-audit"; do [ -f "$H/scripts/verdict.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1
node "$H/scripts/verdict.mjs" .omc/design-audit/<YYYY-MM-DD>/02-scorecard.json
```

Write `03-verdict.md` with the script's `verdict` and one sentence on why. The rule is mechanical: never re-score to reach a preferred verdict. If the script says REDESIGN, the handoff is REDESIGN, even when the user wanted a refinement. A `note` of `zero-on-non-load-bearing` means the total alone would have read as REFINE and a zero on a non-load-bearing principle blocked it; say so in the verdict sentence.

Then list the three to five highest-leverage moves, each tied to a principle and an evidence anchor.

## Phase 4: Plan handoff

Write `04-handoff-prompt.md` containing exactly one fenced prompt for `/oh-my-claudecode:plan`, built from the template for the verdict in `references/handoff-templates.md`. Replace every bracket with concrete content, and quote the verdict sentence and the moves inline. The next session reads only this file, so it must need no other lookup. Do not implement anything; the plan takes it from here.

## Completion

The audit is done when every artifact of the path it took exists: `00-scope.md` always; for NEW (Phases 1 and 2 skipped) `02-scorecard.json` and no evidence file; for REFINE and REDESIGN the evidence and the scorecard of Phases 1 and 2 as well. Also done when the script printed the verdict, the verdict in `03-verdict.md` matches the script, and the handoff prompt quotes it.
