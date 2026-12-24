namespace InlineSubproof

theorem main (n : Nat) : n + 0 = n := by
  have h : 1 + 1 = 2 := by decide
  have _ := h
  omega

end InlineSubproof
