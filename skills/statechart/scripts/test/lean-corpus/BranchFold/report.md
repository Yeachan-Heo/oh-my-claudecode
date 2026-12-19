# BranchFold.main

Clean. Closed proof resting on standard axioms at most (propext).

File: `BranchFold.lean` · Module: `BranchFold` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 2 drawn of 2.

## Axioms
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `c : Color`
  `⊢ score c = 1`
  Tactics: `cases c`
- **root.0[1] (red)** (clean, assigned, proof)
  `⊢ score Color.red = 1`
  Tactics: `simp [score]`
- **root.0[2] (green)** (clean, assigned, proof)
  `⊢ score Color.green = 1`
  Tactics: `simp [score]`
- **root.0[3] (blue)** (clean, assigned, proof)
  `⊢ score Color.blue = 1`
  Tactics: `simp [score]`

## Lemmas
- `BranchFold.main` (theorem, BranchFold:13)
  `∀ (c : BranchFold.Color), BranchFold.score c = 1`
  Library: Eq.symm, eq_self, of_eq_true
