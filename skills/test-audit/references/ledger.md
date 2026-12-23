# Test audit ledger

One ledger per lane, at `.omc/test-audit/<lane>.md`. Write it before any test is edited. The ledger is working evidence, not a product change: keep it out of commits.

## Template

```markdown
# Test audit: <lane>

Base: <branch> <sha>
Owner files: <production files and entry points>
Baseline: <test files> run, <passed> passed, <failed> failed (failures are possible product bugs)

| file | declaration | rating | evidence | absorbing owner |
| --- | --- | --- | --- | --- |
| tests/example.test.ts:42 | it("rejects an empty key") | R | contract: empty key is refused before storage; catches silent write of an empty key | |
| tests/example.test.ts:60 | it("returns something") | D | no contract: asserts only that a value exists | none: no contract remains |
| tests/example.test.ts:75 | it("lists every item") | F | assertion passes when one of three items is missing; changed to exact list | |
| tests/other.test.ts:12 | it("maps a timeout") | C | covered by the boundary table | tests/boundary.test.ts, case "timeout" |
```

## Rules

- `file` and `declaration` point at the exact line. An `it.each` gets one row per row only when the ratings differ.
- `rating` is R, F, C, or D as defined in SKILL.md.
- `evidence` names the contract and the bug it catches (R), the assertion that was repaired (F), the proof that remains (D), or the transfer target (C).
- `absorbing owner` is required for C, naming the test file and the case that receives the assertion. It is empty for R, F, and D.
- Every declaration has a row. A lane with a missing row is not finished.
