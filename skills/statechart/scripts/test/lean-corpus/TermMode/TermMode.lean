namespace TermMode

open Classical in
theorem decidable_prop (P : Prop) : P ∨ ¬P :=
  em P

theorem main (P : Prop) : P ∨ ¬P :=
  decidable_prop P

end TermMode
