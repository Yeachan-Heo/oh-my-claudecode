namespace BranchFold

inductive Color where
  | red
  | green
  | blue

def score : Color → Nat
  | .red => 1
  | .green => 1
  | .blue => 1

theorem main (c : Color) : score c = 1 := by
  cases c <;> simp [score]

end BranchFold
