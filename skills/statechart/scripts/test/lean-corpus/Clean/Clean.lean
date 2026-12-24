namespace Clean

/-- Doubling a natural number preserves zero. -/
theorem double_zero : 0 + 0 = 0 := rfl

def double (n : Nat) : Nat := n + n

/-- Helper for successor doubling. -/
theorem double_succ (n : Nat) : double (n + 1) = double n + 2 := by
  simp [double]
  omega

/-- Every natural number has an even double. -/
theorem main (n : Nat) : ∃ k, double n = 2 * k := by
  induction n with
  | zero =>
    refine ⟨0, ?_⟩
    exact double_zero
  | succ m ih =>
    obtain ⟨k, hk⟩ := ih
    refine ⟨k + 1, ?_⟩
    rw [double_succ, hk]
    omega

end Clean
