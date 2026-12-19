# ErrorTactic.main

Audit findings: 2 unproven paths, failing steps.

File: `ErrorTactic.lean` · Module: `ErrorTactic` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 3 drawn of 3.

## Doubt paths
1. failing step in ErrorTactic.main (5:9): ErrorTactic.main
2. failing step in ErrorTactic.main (6:10): ErrorTactic.main

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (restsOn, assigned, proof)
  `b : Bool`
  `n : Nat`
  `⊢ n + 1 = 0`
  Tactics: `cases b with`
- **root.0 (When true)** (error, assigned, error)
  `n : Nat`
  `⊢ n + 1 = 0`
  Failing step: `rfl`
- **root.1 (When false)** (error, assigned, error)
  `n : Nat`
  `⊢ n + 1 = 0`
  Tactics: `omega`
  Failing step: `omega`

## Lemmas
- `ErrorTactic.main` (theorem, ErrorTactic:3)
  `∀ (b : Bool) (n : Nat), n + 1 = 0`

## Messages
- error at 5:12: Tactic `rfl` failed: The left-hand side
  n + 1
is not definitionally equal to the right-hand side
  0

case true
n : Nat
⊢ n + 1 = 0
- error at 6:13: omega could not prove the goal:
a possible counterexample may satisfy the constraints
  a ≥ 0
where
 a := ↑n
