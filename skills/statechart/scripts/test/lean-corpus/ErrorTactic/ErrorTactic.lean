namespace ErrorTactic

theorem main (b : Bool) (n : Nat) : n + 1 = 0 := by
  cases b with
  | true => rfl
  | false => omega

end ErrorTactic
