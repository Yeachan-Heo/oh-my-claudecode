# Multi-phase or multi-PR plan

Native owner: [plan](../../plan/SKILL.md). The deliverable is a pending-approval plan, never implementation. Selecting this recipe does not start execution, persistence, or publication.

## Procedure

1. For an obvious one-or-two-file change, say that a multi-phase plan adds no value and stop. Do not use that decision as permission to implement.
2. Settle empirical design questions with [prototype](prototype.md) only when scratch execution is already authorized. Otherwise describe the bounded experiment as a pending prerequisite. Ask about product preferences that no experiment can settle. Planning authority alone does not permit source edits or mutation-oriented commands.
3. Write a plan in the native planning artifact location. Open with the outcome, proposed PR identifiers in landing order, and a dependency graph. Name independent changes branching from trunk, dependency edges, each owner's files, shared-write boundaries, and the earliest verifiable unit.
4. Give each proposed PR one change and its own checkboxes for dependencies, writable files, implementation scope, observable result, and evidence. The plan is executable one unit at a time, with checks before the next unit. Keep independent work independent rather than inventing a stack.
5. Include unit, real-interface, and performance evidence boxes per PR. The real-interface box names a concrete CLI, UI, or API scenario and pass predicate. The performance box names metric, probe, trunk baseline to measure first, and failing threshold. A truly inapplicable dimension keeps an explicit reason and review, rather than a fabricated pass. Tests alone do not replace a missing required live or performance result.
6. Mark interaction-changing PRs for operator review before merge. Record other product, security, deployment, data-loss, permission, and publication gates explicitly. Neither a verifier nor green CI can supply the operator's approval.
7. If desired, use native [ralplan](../../ralplan/SKILL.md) only within its authorized planning mode for independent plan judgment. Do not activate persistence or execute from this recipe. Use [verify](../../verify/SKILL.md) to check resource references and whether the proposed commands can prove the claims, without representing future runs as completed evidence.
8. Hand back the plan marked pending approval and stop. [Execute](../../execute/SKILL.md), Ralph, Team, or Autopilot begins only on the user's explicit execution go under its own native lifecycle.

## Availability and boundaries

Use host-supported planning artifacts and existing tools. Missing live drivers, perf probes, access, or independent review are named open prerequisites. Do not install dependencies, run paid evaluations, open PRs, or change config to make a plan look executable.

Return the plan path, proposed PR order and dependencies, review-gated changes, and what remains unproven. A plan is not verification of the future implementation.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/multi-phase-plan.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
