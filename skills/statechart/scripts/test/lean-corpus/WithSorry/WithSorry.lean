namespace WithSorry

/-- Unfinished helper lemma. -/
theorem bad_helper (n : Nat) : n + 1 > 0 := by
  sorry

theorem main (b : Bool) (n : Nat) : n + 1 > 0 := by
  cases b with
  | true =>
    exact bad_helper n
  | false =>
    sorry

end WithSorry
