---
name: architect
description: "Shape types and modules before cross-boundary code; for a large or contested design use arena."
aliases: []
metadata:
  credits:
    design-exploration: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
disable-model-invocation: true
omc-on-demand: true
---

# Architect

Design before steel. When a change crosses a function boundary, explore
competing shapes first and commit to one with a written rationale — the
cheapest moment to reject a design is before it has code on it.

## When to use

- new module, new API, changed signature other files call
- a data shape that more than one consumer will encode
- the user asks for a design or says "before you build this..."

## When not to use

- contained single-file changes — build directly
- reviewing an existing design — `review`

## Workflow

1. **Trace and frame**: trace every system the change touches -- entry
   points, the data each owns, who calls it (naming a file is not grounding)
   -- then name the problem in one sentence, the consumers of the design, and
   the invariants it must preserve.

   For a large or contested design, use the `arena` skill instead of steps
   2 and 3, loading it through `skill-router`, only when the user already
   invoked it or authorized its spending. Ask for
   design only, judge by step 3's criteria, then resume at step 4.
   Without that explicit authority, keep the local comparison,
   record that the arena branch did not run, and leave the remaining
   provider/model/spending choices to the user.

2. **Sketch two structurally distinct shapes** locally. For each, identify
   core types, module boundaries, API surface, mutable state owners and
   how each invariant is preserved.
3. **Pick** the shape with one owner per state item and one caller-facing
   way to do each task, where callers need to know least. Compare API surface
   size, boundary clarity, invariant preservation, migration
   cost, deletion ease. Tie-break toward the smaller API and cleaner
   boundary (`minimal-code-discipline`).
4. **Record the decision**: chosen design, why the loser lost, and an
   accepted-deviations register the implementation will reconcile against
   (each deviation: what changed vs the sketch, and the acceptance source).
5. **Hand off**: the design and its invariant list travel with the
   `execute` brief; implementation reconciles deviations rather than
   rediscovering the design. Redesign instead of patching if workarounds
   repeat — the signal is a pattern, not single instances
   (`principles` skill via `skill-router`, Redesign from first principles).

## Rules

- No design is recorded without at least one rejected alternative and the
  reason it lost.
- Types before wiring; data shapes before functions that move them.
- The output is a design plus a decision record, never an implementation.

<!-- omc-native-guidance:playbooks:start -->
## Bundled playbooks
Catalog: `../map/playbooks/index.json` relative to this skill directory.
- `--playbook prototype`: read `../map/playbooks/prototype.md` (native owner `architect`).
Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.
Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.
Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.
<!-- omc-native-guidance:playbooks:end -->
