# NativeDecide.main

Audit findings: 1 unproven path.

File: `NativeDecide.lean` · Module: `NativeDecide` · Lean: `v4.34.1`
Lemmas: 2 drawn of 2 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. unchecked native code (NativeDecide.main._native.native_decide.ax_1): NativeDecide.main -> NativeDecide.main._native.native_decide.ax_1

## Axioms
- `NativeDecide.main._native.native_decide.ax_1` (unchecked native code)

## Goals
- **root** (restsOn, assigned, proof)
  `⊢ 2 + 2 = 4`
  Tactics: `native_decide`

## Lemmas
- `NativeDecide.main` (theorem, NativeDecide:3)
  `2 + 2 = 4`
  Library: of_decide_eq_true
- `NativeDecide.main._native.native_decide.ax_1` (axiom, NativeDecide:4)
  `decide (2 + 2 = 4) = true`
