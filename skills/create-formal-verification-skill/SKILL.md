---
name: create-formal-verification-skill
description: "Create a project-local formal check for one high-risk code promise that catches actual code breaks."
aliases: []
metadata:
  credits:
    formal-verification-method: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
disable-model-invocation: true
omc-on-demand: true
---

# Create a formal verification skill

Verify one promise whose failure harms users and whose breaking cases tests rarely reach. Leave a project-local skill that another agent can use without re-deriving the model. A proof covers its stated code, model, bounds, and assumptions, not the whole application.

## 1. Choose the promise and tool from the code

Start with the area the user named or the highest-risk promise evident in source and recent incidents. State the promise and the harm from breaking it in one plain sentence each. Choose one property per generated skill.

Use the lowest-cost tool that answers the question.

- For ordering, concurrency, locks, or retries, prefer a small model checked with TLA+. Model actual atomic steps and check safety plus liveness where the promise requires it.
- For a property of all inputs to the code, prefer a verifier that runs on the real implementation, such as Kani for supported Rust code.
- For exact arithmetic or a property at every size where a finite bound is insufficient, use a proof assistant such as Lean.
- When no suitable verifier supports the implementation language, run generated-input checks against the actual code and label them testing, not proof. A hand-written copy of the function is not an actual-code fallback.

Use repo-provided tooling first. Record the exact installed tool version and prerequisites. If a tool is missing, report the missing executable and affected check as blocked. Do not auto-install a verifier, dependency, or model runtime.

### Safe prerequisites before execution

Before running any check or handing off to `statechart`, inspect the installed instructions and helper's prerequisite resolution without launching it. Use only an already installed TypeScript runtime and dependencies. Preserve the user's no-install restriction.

- For TLA+, require absolute paths to existing, approved files in `TLA2TOOLS` for `tla2tools.jar` and `JAVA` for a Java 11 or later binary. The current helper has no no-install flag. Without `TLA2TOOLS`, it can request `mise install` even when `JAVA` is set. Do not use PATH lookup, tool-manager installing shims, or the helper's first run as an availability probe.
- For Lean, retain `LEAN_SYSROOT` as an absolute, existing, approved sysroot containing `bin/lean` and `bin/lake`. Keep the installed helper's version and offline dependency checks. Do not substitute PATH or elan shims.
- Use an owned scratch fixture and a new or empty output directory for statechart. Missing ownership or an unsafe output path is a blocker.

If any prerequisite is missing, unapproved, or unsafe to probe, stop before invoking the helper or recorded check. Report `blocked` and `verifier-blocked` with the missing prerequisite and unattempted command. Do not request installation or retry through a package manager. The `statechart` handoff remains required for every TLA+ result. Formal verification remains blocked even when TLC passed until that handoff completes. Resume only within existing authorization after the prerequisites are available. Carry this boundary into the generated skill.

## 2. Bind the verification to the implementation

Keep models, property files, and owned drivers in the project verification directory, normally `.claude/skills/verify-formal-<property>/`. Respect an existing canonical project skill and its directory. Do not overwrite unrelated user or bundled skills. Use real repo paths and nouns, with no unexplained placeholders.

Record a coverage table that maps each property and each abstract step to the covered files, functions, and source locations. Explain the code-to-abstraction mapping, including branches, state writers, ranges, and atomic boundaries. A step treated as indivisible must be indivisible in the code. A citation alone does not establish that correspondence.

Open the model or property description with an assumptions register. Number every assumption and cite the code it abstracts. Mark `(!)` when the implementation does not guarantee it, including clock behavior, PID reuse, filesystem atomicity, integer widths, or scheduling fairness. Record bounds, state limits, generated-input seeds where applicable, and exclusions. Explain why those bounds are sufficient for the claimed result.

Record the synchronization commit where you confirmed this mapping. If relevant worktree changes are uncommitted, list their diff identity alongside the commit so the commit alone does not claim to cover them. Move the synchronization commit only after confirming that the verification describes the checked code.

## 3. Run, replay, and retain evidence

Run the exact check on the current implementation or its explicitly mapped model. Retain the command, tool version, revision, output, exit status, seed or bounds, and artifacts. A missing prerequisite is blocked, not a failed property and not a pass.

For each counterexample, translate the trace into steps using the code's function and state names. Replay those steps against the real implementation. If a step cannot occur, correct the abstraction and explain the modeling error. If every step can occur, report the product bug and its harm before changing the model. Do not weaken a promise to make current code pass. Product fixes require a separate task.

After the safe prerequisite checks above, invoke the canonical [`statechart`](../statechart/SKILL.md) skill through `skill-router` to interpret every TLA+ result, including successful checks. Refer to `statechart` by name in generated skills and follow its installed instructions within that boundary. Copy no machine-specific statechart commands, options, or script paths into generated skills or helpers.

## 4. Write the rerunnable project skill

Include frontmatter with the property name and when to use the check. From this skill alone, the next agent must be able to find the covered code and run the verification. Include these records.

- The promise, user harm, and the chosen tool with its exact version and reason.
- Covered files and functions, source citations, code-to-abstraction bindings, and the synchronization commit.
- Numbered assumptions, bounds, exclusions, and any uncommitted diff identity.
- The exact repo-specific run command, prerequisites, expected pass criteria, and retained evidence location.
- Counterexample replay instructions and how to distinguish a modeling error from a product bug.
- The actual-code breaking change used to validate detection, how to restore it safely, and the baseline result after restoration.
- When to use `maintain-formal-verification-skill` (load it through `skill-router`) and when the synchronization commit can advance.

For generated-input fallback checks, state the tested cases, seed, and limits. They never earn `formally-verified` merely because they pass.

## 5. Prove the check can detect a break

Follow the generated skill as a fresh reader would. In an isolated scratch copy, make an intentional break in the actual covered code that violates the promise, such as removing a guard or reordering real steps. Preserve existing dirty work. Run the generated instructions unchanged and require detection of that break. For model-based checks, confirm that the code-to-abstraction synchronization procedure exposes the actual-code mutation. Mutating only a toy model does not satisfy this check.

If the check misses the break, repair the verification or its mapping, not the scratch mutation. If detection cannot be demonstrated, report the generated skill as an unproven draft. Drop only the owned scratch change and rerun to confirm the original result returns, whether passing or failing only on findings already reported. Retain both runs and the mutation diff as evidence.

## 6. Record and hand off

Use the locked ledger writer. Import `appendLedgerEntry` and `defaultLedgerPath` from the installed package's `dist/features/verification-ledger/index.js`. Resolve the package root through native discovery. The entry needs `ts`, `kind`, `verdict` and `evidence`; `kind` names the workflow that ran the check, for example `fix-ci`. Call `appendLedgerEntry(defaultLedgerPath(), entry)` with the checked revision, command, and retained evidence. Never append raw TSV rows or hard-code a state directory. The writer owns locking, header creation, and cell sanitization.

Record `formally-verified` only for a green formal rerun within the declared scope after the detection check. Record `verifier-failed` with a real counterexample and `verifier-blocked` for an unmet prerequisite. Generated-input testing can earn `unit-test-verified` when its actual-code tests ran, not a formal verdict. No positive row conceals an unresolved finding.

Tell the user what was checked, why the tool fits, the bounds and assumptions, the result in plain words, the reproduction and rerun command, and what remains outside coverage. A loaded skill or a unit test of its instructions proves only the loaded contract. It does not prove a generated formal check ran or detected an actual-code break. Load `maintain-formal-verification-skill` through `skill-router` and hand later drift to it.
