# WithSorry.main

Audit findings: 2 unproven paths.

File: `WithSorry.lean` · Module: `WithSorry` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 3 drawn of 3.

## Doubt paths
1. unproven gap (sorry) in WithSorry.main (12:4): WithSorry.main
2. unproven gap (sorry) in WithSorry.bad_helper (5:2): WithSorry.main -> WithSorry.bad_helper

## Axioms
- `sorryAx` (unproven gap (sorry))

## Goals
- **root** (clean, assigned, proof)
  `b : Bool`
  `n : Nat`
  `⊢ n + 1 > 0`
  Tactics: `cases b with`
- **root.0 (When true)** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ n + 1 > 0`
  Tactics: `exact bad_helper n`
- **root.1 (When false)** (sorry, assigned, sorry)
  `n : Nat`
  `⊢ n + 1 > 0`
  Tactics: `sorry`

## Lemmas
- `WithSorry.main` (theorem, WithSorry:7)
  `∀ (b : Bool) (n : Nat), n + 1 > 0`
- `WithSorry.bad_helper` (theorem, WithSorry:4) — Unfinished helper lemma.
  `∀ (n : Nat), n + 1 > 0`

## Messages
- warning at 7:8: declaration uses `sorry`
