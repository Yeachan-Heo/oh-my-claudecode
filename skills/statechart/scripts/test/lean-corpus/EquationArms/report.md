# EquationArms.main

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `EquationArms.lean` · Module: `EquationArms` · Lean: `v4.34.1`
Lemmas: 1 drawn of 1 · Proof blocks: 2 drawn of 2.

## Axioms
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root0** (clean, assigned, proof)
  `⊢ 0 + 0 = 0`
  Tactics: `rfl`
- **root1** (clean, assigned, proof)
  `k : Nat`
  `⊢ k + 1 + 0 = k + 1`
  Tactics: `have ih := main k`; `omega`

## Lemmas
- `EquationArms.main` (theorem, EquationArms:3)
  `∀ (n : Nat), n + 0 = n`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, Nat.lt_or_gt_of_ne, Or.elim, le_of_le_of_eq, of_decide_eq_true
