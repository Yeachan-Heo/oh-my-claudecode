namespace EquationArms

theorem main : ∀ n : Nat, n + 0 = n
  | 0 => by rfl
  | k + 1 => by
    have ih := main k
    omega

end EquationArms
