namespace Mutual

mutual
  /-- Every even step is reflexive. -/
  theorem even_ge : ∀ n : Nat, n ≥ 0
    | 0 => by omega
    | k + 1 => by
      have _ := odd_ge k
      omega

  /-- Every odd step is reflexive. -/
  theorem odd_ge : ∀ n : Nat, n ≥ 0
    | 0 => by omega
    | k + 1 => by
      have _ := even_ge k
      omega
end

/-- Combines both mutual theorems. -/
theorem main (n : Nat) : n ≥ 0 ∧ n ≥ 0 := by
  exact ⟨even_ge n, odd_ge n⟩

end Mutual
