# InlineSubproof.main

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `InlineSubproof.lean` · Module: `InlineSubproof` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 1 drawn of 1.

## Axioms
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `n : Nat`
  `⊢ n + 0 = n`
  Tactics: `have h : 1 + 1 = 2 := by decide`; `have _ := h`; `omega`

## Lemmas
- `InlineSubproof.main` (theorem, InlineSubproof:3)
  `∀ (n : Nat), n + 0 = n`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, Nat.lt_or_gt_of_ne, Or.elim, le_of_le_of_eq, of_decide_eq_true
