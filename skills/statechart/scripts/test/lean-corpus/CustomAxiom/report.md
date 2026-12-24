# CustomAxiom.main

Audit findings: 1 unproven path.

File: `CustomAxiom.lean` · Module: `CustomAxiom` · Lean: `v4.34.1`
Lemmas: 3 drawn of 3 · Proof blocks: 1 drawn of 1.

## Doubt paths
1. custom axiom CustomAxiom.oracle: CustomAxiom.main -> CustomAxiom.helper -> CustomAxiom.oracle

## Axioms
- `CustomAxiom.oracle` (custom axiom)

## Goals
- **root** (restsOn, assigned, proof)
  `n : Nat`
  `⊢ n = n`
  Tactics: `exact helper n`

## Lemmas
- `CustomAxiom.main` (theorem, CustomAxiom:7)
  `∀ (n : Nat), n = n`
- `CustomAxiom.helper` (theorem, CustomAxiom:5)
  `∀ (n : Nat), n = n`
- `CustomAxiom.oracle` (axiom, CustomAxiom:3)
  `∀ (n : Nat), n = n`
