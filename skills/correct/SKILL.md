---
name: correct
description: "Eliminate recurring agent mistakes through architecture first, then types, actionable lint, observable tests, and irreducible prose. Prove each enforcement catches a real past mistake with the same command locally and in CI."
aliases: []
metadata:
  credits:
    mistake-elimination: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Correct

Make recurring mistakes structurally difficult to repeat. Assume the next contributor sees only a few files and copies the nearest example.

## Workflow

1. Collect evidence within the requested project scope. A mistake class recurs once it has happened twice. Group by root cause, not symptom. Read relevant commits, reverts, reviews, instructions, and workaround comments along with the native records below.
2. Rank classes by frequency and cost. A feedback note's `count` includes the first statement. A count of 3 means two repetitions. Rank such notes first and treat a missing count as 1. Take one class at a time.
3. Choose the highest effective level in this order:
   1. **Architecture.** Give state one owner and each task one supported route. Hide internal imports, replace hand-synced lists with one source of truth, and delete obsolete alternatives and dead code before adding checks.
   2. **Types.** Make illegal states unrepresentable. When bad code still compiles, add an actionable lint or CI check that names the replacement file, type, or function. For existing widespread debt, prevent new instances rather than hiding the debt.
   3. **Observable behavior.** Test the real entry point, including boundary failures where relevant. Fix or delete tests that pass when behavior breaks or fail on an internal-only change. A script or codemod can make the correct action repeatable, but its output also needs a check.
   4. **Irreducible judgment.** Use prose only for a decision that architecture, types, lint, and behavioral tests cannot enforce. Explain why the higher levels do not fit.
4. Implement the selected fix within scope. Preserve existing enforcement rather than weakening it to pass. Document any legitimate exception at the offending use with its reason and existing approval or expiry policy. Do not invent a new approval requirement.
5. Give a negative demonstration on a real historical mistake. Recreate that mistake in an isolated fixture or temporary copy, show the new check failing for the intended reason, then show corrected behavior passing. Capture actual output and exit status. Wire the same enforcement command into local checks and CI. Run the same command locally and in CI, or report CI as not checked if you cannot run or inspect it. A check you have never seen fire remains unproven.
6. Keep a rule, enforcement, and evidence table in the authorized project record. Update an existing table rather than creating another source of truth. If no writable record is authorized, return the table in the reply. Do not automatically edit `CLAUDE.md` or `AGENTS.md`. Instruction-file edits need explicit user scope. Drop obsolete prose once structure makes the mistake impossible.
7. Record the evidence in the native verification ledger. Use only the verdict the demonstration earned, as described below.

## Native records

Resolve OMC's state root before reading or writing records. The checkout's `.omc/` is the default. `OMC_STATE_DIR` or a parent `.omc-workspace` can move it. A package-subdirectory launch must not use a stray local `.omc`.

Read relevant `<state-root>/notepads/*/problems.md` and `<state-root>/state/verification-ledger.tsv`. When authorized, read the project's feedback notes under `${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/<project>/memory/`. Stay within the named project and do not scan unrelated histories.

Preserve `<state-root>/state/verification-ledger.tsv` as the native ledger. Record the mistake class, selected level, actual verdict, and repro command with its evidence. A lint or type check catching the mistake earns `enforcement-verified`. A runtime check exercised by a real test earns `unit-test-verified`. Only a formal proof earns `formally-verified`. Never claim a stronger verdict.

## Reply

Give each class with its recurring evidence, selected level, why a higher level did not work, the negative and positive checks, and the rule table or its existing location. Label unexecuted checks honestly.
