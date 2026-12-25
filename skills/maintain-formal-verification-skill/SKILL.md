---
name: maintain-formal-verification-skill
description: "Re-sync formal checks after code changes. Run the old check first, inspect changes since the synchronization commit, update bindings and justified promise changes, replay failures, and report bugs or blocked checks."
aliases: []
metadata:
  credits:
    verification-maintenance: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Maintain a formal verification skill

Bring the verification back into correspondence with the code after changes that skipped the check. A green run of a stale model is not evidence about current code.

## Outcomes and edit scope

Give each check an outcome.

- `in-sync` means no covered change alters what the verification describes, and the check passes.
- `updated` means the verification now describes the changed code, and its rerun result is recorded.
- `product-bug` means the verification describes current code and that code breaks the promise.
- `blocked` means synchronization or execution could not finish. Name the missing prerequisite or unresolved binding.

`updated` and `product-bug` can coexist. An update can restore the code-to-abstraction mapping and then expose a real bug. An old pass before that update was a pass on a stale description.

Edit only the verification skill, models, owned drivers, and property files. Do not edit product code. Keep product fixes in a separate change. A failing promise remains a finding unless evidence shows the promise changed intentionally.

## 1. Find the existing checks and bindings

Use native project discovery or the target named by the user. Find checks by their behavior, not only a `verify-formal-*` filename. Keep the resolved canonical project directory. If no check exists, point to `create-formal-verification-skill` rather than inventing a target.

For each check, collect the promise, covered files and functions, source bindings, state writers, assumptions, bounds, tool version, run command, replay instructions, evidence location, and synchronization commit. When no synchronization commit was recorded, use the last commit that changed its verification files and state that fallback. Include current worktree changes in the review and identify their diff separately from the commit.

### Safe prerequisites before execution

Before running any old or updated check or handing off to `statechart`, inspect the installed instructions and helper's prerequisite resolution without launching it. Use only an already installed TypeScript runtime and dependencies. Preserve the user's no-install restriction.

- For TLA+, require absolute paths to existing, approved files in `TLA2TOOLS` for `tla2tools.jar` and `JAVA` for a Java 11 or later binary. The current helper has no no-install flag. Without `TLA2TOOLS`, it can request `mise install` even when `JAVA` is set. Do not use PATH lookup, tool-manager installing shims, or the helper's first run as an availability probe.
- For Lean, retain `LEAN_SYSROOT` as an absolute, existing, approved sysroot containing `bin/lean` and `bin/lake`. Keep the installed helper's version and offline dependency checks. Do not substitute PATH or elan shims.
- Use an owned scratch fixture and a new or empty output directory for statechart. Missing ownership or an unsafe output path is a blocker.

If any prerequisite is missing, unapproved, or unsafe to probe, stop before invoking the helper or recorded check. Report `blocked` and `verifier-blocked` with the missing prerequisite and unattempted command. Do not request installation or retry through a package manager. The `statechart` handoff remains required for every TLA+ result. Formal verification remains blocked even when TLC passed until that handoff completes. Retain the prior synchronization commit. Resume only within existing authorization after the prerequisites are available. Carry this boundary into the maintained skill.

## 2. Run the old check before editing

Execute each check as recorded before changing its model, driver, properties, or expectations. Retain the exact command, tool version, output, exit status, revision, bounds, and counterexamples. An old pass only establishes that the old description passes. An old failure is not yet classified as drift or a product bug.

If a tool, credential, platform, or required artifact is missing, record the attempted check and prerequisite as blocked. Do not auto-install tooling. Do not advance the synchronization commit for a blocked check.

## 3. Inspect every covered change since synchronization

Diff all covered files from the synchronization commit to the checked revision, read each relevant commit message, and include uncommitted changes. Follow renamed, moved, split, and extracted functions beyond their old paths. Search for new writers of the guarded state, new callers, changed ranges, and new routes around existing guards. A file list limited to old citations can miss a new mutation path.

Classify each change against the verification itself.

- **No effect.** The code change does not alter a modeled step, input range, assumption, or covered behavior. Confirm this against the model or driver, not only the commit message.
- **Abstraction drift.** The verification no longer describes the code. An atomic step split, a branch changed, a guard moved, or a new writer reaches guarded state.
- **Intentional promise change.** Tests, a doc comment, a changelog, or the commit explicitly changes the guarantee. Cite that evidence.
- **Possible broken promise.** The behavior changed without evidence that the promise changed. Preserve the property and investigate failures as bug candidates.

Re-check every numbered assumption against current code, including assumptions the code still does not guarantee. Update source anchors only after checking their meaning. If most bindings changed, report that the old model needs regeneration rather than treating citation edits as synchronization.

## 4. Update from code before looking for a pass

Make each abstract step point to current files and functions. Explain the code-to-abstraction mapping, including new writers and moved functions. Keep one indivisible verification step aligned with one indivisible code step. Rewrite the mapping from the implementation before rerunning. Do not choose an abstraction because it hides a failing schedule.

Change a property only for an intentional promise change. Record the old promise wording, the new promise wording, and the cited justification. An unexplained weaker property is not a correction. Keep bounds unless the implementation makes them wrong. Report every bound reduction, its reason, and the cases no longer covered.

## 5. Rerun, replay, and test detection

Run the updated verification and retain its output.

- On a pass, make an intentional promise-breaking change in the actual covered code in an isolated scratch copy. Follow the updated skill unchanged and confirm that it detects the break. For model-based verification, this includes the code-to-abstraction synchronization check. Changing only a hand model is insufficient. If detection fails, the verification is not proven current. Restore only the owned scratch change and confirm the original result returns.
- On a failure, replay the counterexample against real code step by step. An impossible step is a modeling error. Correct that mapping and explain it. A trace whose steps all occur in the implementation is a product bug. Report the introducing commit when identifiable, the steps in the code's terms, and the user harm. Retain any cheap actual-code reproduction without modifying the product tree.

After the safe prerequisite checks above, invoke the canonical [`statechart`](../statechart/SKILL.md) skill for every TLA+ result. Refer to `statechart` by name in the maintained skill. Follow its installed instructions within that boundary rather than copying machine-specific commands, options, or script paths.

When no suitable verifier supports the implementation language, generated-input checks must call the actual code. Report their seed, sampled cases, and limits as testing, not proof. They never become `formally-verified` by changing the label.

## 6. Update synchronization and record the result

Update covered files and functions, bindings, assumptions, bounds, tool version, commands, replay instructions, and evidence paths. Advance the synchronization commit only after confirming that the verification describes that revision and completing the rerun. A passing check also needs the actual-code break-detection check. A failing check needs a counterexample replay that confirms the implementation shares the bug. Such a synchronized failure reports `updated` plus `product-bug`. Record that failure rather than implying the new synchronization commit means a pass.

For a blocked check, retain the prior synchronization commit and state which bindings or execution steps remain unchecked. Never mark an unrerun check current. Follow the maintained skill once as the next agent would before handing off.

Use `appendLedgerEntry` and `defaultLedgerPath` from the installed package's `dist/features/verification-ledger/index.js`. `kind` names the workflow that ran the check, for example `fix-ci`. Call `appendLedgerEntry(defaultLedgerPath(), entry)` with the checked revision and retained evidence. Never append raw rows or hard-code a state directory. The writer owns locking, header creation, and cell sanitization.

Record `formally-verified` only after a green formal rerun and demonstrated detection. A real counterexample earns `verifier-failed`. A missing prerequisite earns `verifier-blocked`. Actual-code generated-input tests can earn `unit-test-verified`, not formal proof. Never write a positive verdict over an unresolved failing property.

## Report

For each check, report the outcome, synchronization commit before and after, commits and worktree changes examined, and why each verification change was needed. Include justified old and new promises, assumptions, bounds, rerun evidence, the intentional break detected, and the restored baseline result. Separate abstraction drift from product bugs and blocked prerequisites. List new code still outside coverage. Loaded-contract tests do not establish that a generated verifier or its actual-code break check ran.
