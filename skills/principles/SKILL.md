---
name: principles
description: "Twenty-four engineering principles in five groups, mapped to the lane carrying each — premise testing, root causes, honest verification, domain modeling, convergence, context discipline. For design, debugging, or delegation briefs."
aliases: []
metadata:
  credits:
    principles-library: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Engineering Principles

Twenty-four principles distilled for OMC's lanes from the pstack principle
library (credited above) and rewritten against OMC's own mechanisms. Each
names when it applies and which lane carries it. This is a discipline
skill: it shapes how work is done; it never gates delivery on its own.

## When to use

- a fix has failed twice, or two fixes share one explanation
- non-trivial work needs a rerunnable tool or check, even on its first attempt
- debugging, verification, or benchmarking work is starting
- a design choice repeats a shape assumption across files
- delegation prompts are being written and a lane's standing principles
  should travel with the brief

## When not to use

- a one-line mechanical edit with an obvious check
- a hotfix under time pressure — state which principle you skipped and why
  in one line, then proceed

## Core

### Laziness Protocol

Refactoring, sizing a diff, or tempted to add abstractions, layers, or
signal threading. Bias to deletion and the smallest change that solves the
problem. Composes with `minimal-code-discipline`. Carried by `executor` and
`code-simplifier`.

### Foundational Thinking

Before writing logic: core types and data structures, scaffold-vs-feature
sequencing, what concurrent actors share. Carried by `architect` and
`planner`.

### Redesign from First Principles

Integrating a new requirement into an existing design. Redesign as if the
requirement had been foundational from day one, instead of patching the old
shape around it. Carried by `architect`.

### Attack the premise

When two or more attempted fixes share one assumption and all failed the
same gate, stop writing fix three. Write the shared assumption down, test
it directly, and let the result choose the next move. Carried by `critic`
during plan gap analysis and by `debugger` before a third retry.

### Subtract before you add

Before sequencing an addition, refactor, or rewrite, remove the dead weight
first and build on the simpler base. Carried by `executor` and
`code-simplifier`.

### Minimize reader load

Reviewing or shaping code that is hard to trace. Count layers and hidden
state, collapse one-caller wrappers, shrink mutable scope. Carried by
`code-simplifier` and `writer`.

### Outcome-oriented execution

Planned rewrites and migrations with explicit phase boundaries. Converge on
the target architecture without throwaway compatibility states. Declare
where intermediate breakage is acceptable, keep it scoped and reversible,
and keep checks for actively touched areas. Require full static and runtime
verification at completion. Carried by `planner`.

### Experience first

Product, UX, or feature-scope tradeoffs. Choose user delight over
implementation convenience, and say the tradeoff out loud when you take it.
Carried by `designer`.

### Exhaust the design space

A novel interaction or architectural decision with no precedent. Build 2-3
competing options and compare before committing — the `arena` and
`architect` skills are this principle operationalized. Carried by
`architect`.

### Build the lever

Any non-trivial work, including a first analysis or check, needs a tool that
does or proves it. Do the first unit by hand, then build the smallest
codemod, script, generator, or rerunnable check and rerun it on that unit.
Make it safe to rerun and leave the tool as the reviewable artifact, not a
framework. A couple of obvious edits can skip it. Carried by `executor`.

## Architecture

### Model the domain

When stateful logic branches a lot or repeats a shape assumption across
files, encode the domain in a state machine, typed model, table, registry,
reducer, or collection that removes branches or invalid states. Keep boring
local code when its shape is clear and unlikely to grow. An abstraction
that adds indirection without removing a problem does not earn its place.
Carried by `architect`.

### Boundary discipline

Wiring validation, error handling, or framework adapters. Guards at system
boundaries, trust internal types, keep business logic pure. Carried by
`architect` and `executor`.

### Type system discipline

Designing types or signatures in any typed language. Make illegal states
unrepresentable, brand primitives, parse external data at boundaries; in
TypeScript, `typescript-best-practices` grounds this in syntax. Carried by
`architect` and `executor`.

### Make operations idempotent

Design commands, lifecycle steps, and loops to converge after crashes and
retries. Read the current state, compare it with the goal, and apply only
the difference. Reconcile stale locks, temporary files, half-written records,
and claimed jobs using evidence valid at every possible crash point.
Write to a temporary path and rename into place where appropriate. Test a
second run and a restart after each partial step. Carried by `executor`.

### Migrate callers, then delete legacy APIs

For an internal API with no external compatibility obligations, migrate
every caller and delete the old API in one wave. Update tests to the new
contract and remove tests that only protect old implementation details.
Public consumers, persisted formats, and promised compatibility require an
explicit migration policy instead. Carried by `executor`.

### Separate before serializing shared state

Concurrent actors might write the same file, branch, key, or object.
Eliminate the sharing first (a writer per worktree is OMC's house form);
locking is the fallback, not the first move. Carried by `executor` and
`team`.

## Verification

### Prove it works

Done means verified against the real artifact — the command's actual
output, the passing test, the rendered page — never a proxy and never "it
compiles". The `verify` skill owns the evidence format. Carried by
`verifier`.

### Fix root causes

Reproduce first. Trace the symptom to the first wrong decision in the code.
When stuck, instrument and read the actual state. Handle a legitimate state
where the code breaks. If that state should never exist, fix its producer
rather than hiding it with a guard, retry, or swallowed error. Search for
and fix the same fault elsewhere. If diagnosis took a deep dig, propose a
cheap always-on signal that would have exposed the deciding fact.
Carried by `debugger` and checked by `verifier`.

### Sequence work into verifiable units

Multi-step work — sweeps, migrations, runs of similar edits — and how
commits and PRs stack. Small units that each end in a check, verified
before the next, ordered so the sequence proves itself. Carried by
`planner` and `git-master`.

### Test behavior, not implementation

Assert what users of the code can observe. A test worth keeping fails when
the behavior breaks and passes when only internals change. Carried by
`test-engineer`.

### Explain the number

Before measuring, state the decision, the result that would change it, and
the noise floor. If run-to-run spread exceeds the effect, report inconclusive
rather than choose a winner. Rule out errors, skipped or cached work, code
that never ran, and an untuned comparison. Measure the limiter with a profile
or counters, not a code-reading guess. Keep run count, spread, and limiter
with the number. Label claims measured, inferred, or guess. The
`benchmark-checklist` skill owns the full procedure. Carried by `scientist`
and any lane reporting measurements.

## Delegation

### Guard the context window

Size phases, cap files per phase, set context or turn budgets, and count
setup, handoff, tool-output, and review overhead before fan-out. Delegate
independent facts or bulk reads when that saves context. Keep decisions and
short evidence summaries in the lead thread rather than raw payloads.
Applies to every lane and the orchestrator.

### Never block on the human

Tempted to ask "should I do X?" on reversible work. Proceed, present the
result, let the human course-correct; reserve questions for genuine
product calls no experiment can settle. Carried by every lane.

## Meta

### Encode lessons in structure

When a correction recurs, replace enforceable prose with a structural fix,
lint rule, metadata flag, runtime check, or rerunnable script. If structure
solves it, use that fix alone. For irreducible judgment, make the instruction
prominent and add a concrete failure example. For example, a checker can
reject a missing evidence path, but a reviewer must judge whether the
evidence supports the claim. Carried by `correct` and `skillify`.

## Distribution map

When delegating, prepend the delegate lane's standing principles to the
brief.

| Lane | Standing principles |
| ---- | ------------------- |
| `critic` | Attack the premise |
| `debugger` | Attack the premise, Fix root causes |
| `verifier` | Prove it works, Fix root causes |
| `test-engineer` | Test behavior, not implementation |
| `architect` | Foundational Thinking, Redesign from First Principles, Model the domain, Exhaust the design space |
| `planner` | Foundational Thinking, Outcome-oriented execution, Sequence work into verifiable units |
| `executor` | Laziness Protocol, Subtract before you add, Make operations idempotent, Boundary discipline, Type system discipline, Migrate callers, Separate before serializing, Build the lever |
| `scientist` | Explain the number |
| `designer` | Experience first |
| `code-simplifier` | Laziness Protocol, Subtract before you add, Minimize reader load |
| `writer` | Minimize reader load |
| `git-master` | Sequence work into verifiable units |
| every lane | Guard the context window, Never block on the human, Encode lessons in structure |

## Reporting

When this skill is active, name in the reply which principle shaped each
non-obvious decision, in one clause. When a principle and an explicit user
instruction conflict, the user wins; say so in one sentence.
