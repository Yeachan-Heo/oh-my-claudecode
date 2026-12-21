# Evidence contracts

Each evidence subagent returns facts for the principles listed against it. It never scores, never recommends, and never invents a finding. The orchestrator writes the consolidated `01-evidence.md` and scores from it.

## Common reporting contract

Every report has these four parts, in this order:

1. **Sources consulted**: exact file paths with line ranges, or screenshot regions, or the URL and the viewport.
2. **Concrete findings**: what is present and what is missing, with quotes or measured values.
3. **Per-principle facts**: facts tagged with the principle number they bear on. Facts, not opinions.
4. **Known gaps**: what could not be inspected and why, for example a surface that needs a login or a build that does not run.

A finding without a citation is rejected. A static repository with no running instance gives inferred facts only; mark each one `INFERRED`.

## Structural (`oh-my-claudecode:explore`)

Principles: 1, 4, 10.

- Interactive element count on the audited surface, with file:line for each.
- Maximum nesting depth of the primary component tree.
- Repeated-pattern count: the same affordance, with the same purpose, in more than one place.
- Dead props and unused imports in the audited components.
- Duplicated affordances: two controls that do the same job.

## Visual (`oh-my-claudecode:designer`)

Principles: 3, 5, 7, 8.

- Spacing scale observed, as a list of pixel values.
- Type scale observed, as a list of pixel values.
- Distinct colour count among the tokens actually rendered or referenced.
- Lowest contrast ratio observed across primary text, with the pair of colours.
- States checklist: empty, loading, error, success, focus, disabled, each present or missing, with the file that holds it.
- Dated trend markers: skeuomorphic residue, fashionable gradients, trend typography, each with a location.

## Copy and honesty (`oh-my-claudecode:analyst`)

Principles: 2, 4, 6.

- Every user-facing string with file:line.
- Primary task steps: the steps a user takes to complete the primary task, in order, each with file:line (principle 2).
- Flagged inflations: superlatives and claims without backing in the code or the product.
- Flagged dark patterns: forced continuity, hidden cost, fake scarcity, confirmshaming, each with location.
- Flagged jargon or unclear labels, with a plain replacement proposed.
- Label-to-behaviour mismatches, with the file:line of both the label and the behaviour.

## Weight and friction (`oh-my-claudecode:explore`)

Principles: 8, 9.

- Initial JavaScript bytes of the primary view, with the build or bundle that produced the number.
- Network request count for the primary view.
- Whether motion is gated by reduced-motion preferences, with the selector or media query.
- Whether dark mode is honoured, with the file that defines it.
- Autoplaying media on the primary view, yes or no, with location.

When a number cannot be measured, the report says so in known gaps. It does not estimate it and present the estimate as a measurement.
