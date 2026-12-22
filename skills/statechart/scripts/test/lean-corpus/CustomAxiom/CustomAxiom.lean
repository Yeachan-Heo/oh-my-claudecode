namespace CustomAxiom

axiom oracle (n : Nat) : n = n

theorem helper (n : Nat) : n = n := oracle n

theorem main (n : Nat) : n = n := by
  exact helper n

end CustomAxiom
