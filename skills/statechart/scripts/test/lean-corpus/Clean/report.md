# Clean.main

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `Clean.lean` · Module: `Clean` · Lean: `v4.34.1`
Lemmas: 3 drawn of 3 · Proof blocks: 3 drawn of 3.

## Axioms
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `n : Nat`
  `⊢ ∃ k, double n = 2 * k`
  Tactics: `induction n with`
- **root.0 (Base case)** (clean, assigned, proof)
  `⊢ ∃ k, double 0 = 2 * k`
  Tactics: `refine ⟨0, ?_⟩`; `exact double_zero`
- **root.1 (Inductive step)** (clean, assigned, proof)
  `m : Nat`
  `ih : ∃ k, double m = 2 * k`
  `⊢ ∃ k, double (m + 1) = 2 * k`
  Tactics: `obtain ⟨k, hk⟩ := ih`; `refine ⟨k + 1, ?_⟩`; `rw [double_succ, hk]`; `omega`

## Lemmas
- `Clean.main` (theorem, Clean:14) — Every natural number has an even double.
  `∀ (n : Nat), ∃ k, Clean.double n = 2 * k`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.natCast_mul, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.mul_congr, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.mul_eval, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, Nat.lt_or_gt_of_ne, Or.elim, congrArg, le_of_le_of_eq, of_decide_eq_true
- `Clean.double_succ` (theorem, Clean:9) — Helper for successor doubling.
  `∀ (n : Nat), Clean.double (n + 1) = Clean.double n + 2`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, Nat.lt_or_gt_of_ne, Or.elim, le_of_le_of_eq, of_decide_eq_true
- `Clean.double_zero` (theorem, Clean:4) — Doubling a natural number preserves zero.
  `0 + 0 = 0`
