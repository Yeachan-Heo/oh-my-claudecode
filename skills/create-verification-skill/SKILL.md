---
name: create-verification-skill
description: "Generate the project's verify skill and feature map from executed repo commands and real user journeys. Include clean launch, instance checks, retained evidence, and owned cleanup for UI, CLI, service, or library behavior."
aliases: []
metadata:
  credits:
    verification-skill-generator: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Create a verification skill

Leave a project-local verification skill that a fresh agent can use to launch the real app, drive a user journey, assert its effects, and keep the proof. Build, test, lint, and typecheck commands remain useful checks, but they do not replace a live journey.

## 1. Discover the project and its verification home

Inspect the repo before asking the user. Record these facts from source, package scripts, Makefiles, CI, and local documentation.

- Identify what users touch, such as a browser, CLI, TUI, desktop app, API, or library public API. Name the primary interface and any others.
- Find the repo's launch command, build prerequisites, ports, environment variables, migrations, seed data, and authentication requirements.
- Reuse existing browser tests, PTY drivers, HTTP clients, or other automation before adding a driver. For a library, call its real public API.
- Identify observable evidence, including screenshots, terminal transcripts, response bodies, files, and persisted records.
- Determine whether separate ports, data directories, profiles, and test accounts allow concurrent instances. Do not drive an unrelated or shared user session.

Resolve the existing project `verify` skill through native discovery. `.claude/skills/verify/SKILL.md` takes precedence over the OMC skill at `<getOmcRoot()>/skills/verify/SKILL.md`, normally `.omc/skills/verify/SKILL.md`. Respect an effective OMC state root relocated by environment or workspace configuration. Preserve the resolved project home and update it in place. Do not overwrite a user skill or the bundled generic `verify` skill. With no project `verify`, create `.claude/skills/verify/SKILL.md`. Preserve an existing per-app skill and its links from the canonical `verify` entry rather than creating a competing copy.

For each candidate build, test, lint, typecheck, format-check, launch, or e2e command, run the applicable check. Record the exact invocation, expected passing output, observed runtime, and prerequisites. Use read-only checks, such as `prettier --check` or ESLint without `--fix`. An unrun command is unverified, with a reason, not a passing check.

If the checkout cannot build or start, report the failing command and prerequisite. Route product fixes to `execute`. Do not generate a supposedly proven skill against a broken base. A required verification-only fixture, such as an empty static directory, belongs in the launch and cleanup instructions and must not hide a product defect.

## 2. Write the runnable contract

Write YAML frontmatter with `name: verify` and a description naming the actual app and interfaces. Keep an existing per-app name when maintaining that skill. Use the repo's real commands, paths, and stable handles. Leave no unexplained placeholders.

Include these sections in the generated skill.

### Launch

Start from an empty disposable data directory or profile. Include the exact build and launch commands, migrations, and seed data needed to reach a usable state. Name all prerequisites and how the run supplies them without touching real profiles, history, credentials, or user data. Missing tools or credentials block the affected journey. Do not install a missing tool automatically.

Wait for usable readiness, not only an open port or a database health response. Assert that initialization finished and the first user operation can run. Record the created process IDs or session handles, the build revision, URL or endpoint, and data directory. Use one owned long-lived instance for a server or UI. For a short-lived CLI or TUI, build once and start each drive in a fresh isolated process or PTY.

### Doctor

Provide one read-only instance check. It verifies the owned process or session, expected version or build revision, endpoint ownership, data directory or profile, usable readiness, and valid test authentication. Run doctor before the first drive, on each fresh CLI session, and after any surprising result. If the process is healthy but the UI is wedged, reset to a known state or relaunch before continuing.

### Drive

Give exact commands or selectors from this repo. Prefer accessible names, stable attributes, prompt strings, and documented routes over coordinates or tab order. List each user entry point and its prerequisites. Pair each action with an assertion about the resulting observable state. A feature reachable through a menu, shortcut, and CLI needs those paths recorded separately.

Exercise real user paths, not internal setters or test-only endpoints. Verify side effects through a second read-only view of stored data, files, or messages as well as visible output. Use mocks only at an existing production boundary. When using dry-run or test mode, observe which files, network actions, and git refs it actually leaves untouched instead of trusting the mode's name.

### Evidence

Name a retained evidence directory outside disposable app data. Capture the action and resulting state with the feature ID, entry point, command, build revision, and observed assertions. Include stdout, stderr, and exit codes for CLI checks, and screenshots with an accessible-state snapshot for UI checks. Preserve failures and unmet prerequisites alongside successful results.

### Cleanup

Stop only processes and sessions created by this run, using their recorded IDs or handles. Never kill by process name. Remove only run-owned disposable data and fixtures, never shared state or retained evidence. Clean failed attempts too. After every cleanup, check that evidence still exists at its named location and that owned processes, sessions, and ports are released.

### Helpers and other checks

Every shipped helper is executable, and the skill shows its invocation. Include the executed build, test, lint, and typecheck checks, their expected outcomes, manual checks, and failure escalation. State which layers each check cannot observe. The generated skill verifies. It never repairs product code.

## 3. Seed the feature map

Create `features/README.md` and one file per identified user-facing feature in the same verification directory. Start with the top three to five features when available. Read the [feature-map example](references/feature-map-example/) for the index and recipe structure. Its Notes app and `control-notes` commands are illustrative, not target-repo facts. Replace them with discoveries from this repo.

Each feature file starts with its user-visible purpose and has these four H2 sections, in order.

1. `Sub-features` lists the behaviors and short IDs.
2. `How to get to it (user POV)` lists the user entry points.
3. `Driving it with <harness>` gives prerequisites, exact actions, assertions, and evidence for the real driver.
4. `Gotchas` records focus rules, timing, isolation limits, and missing prerequisites.

The README indexes every feature file and records baseline setup, driving conventions, and coverage limits. Include all known entry points. A convenient alternative path does not verify an omitted or unreachable path. If seed data lacks a prerequisite, report the journey as blocked and add the reason to `Gotchas`. Never weaken an assertion to make a broken journey pass.

## 4. Prove the generated instructions

Follow the generated skill once end to end on the real app and a real change. Launch from clean disposable data, run doctor, drive one mapped feature, assert its user-visible result and side effects, capture evidence, and clean up. One feature is enough for generation. Mark the remaining features and entry points as not yet live-verified.

After cleanup, confirm that the evidence still exists and owned resources are gone. Run cleanup after every failed iteration before retrying. If a stand-in environment was necessary, list each setup step it supplied that the real target does not. Those differences remain unverified until a real-target run covers them.

A skill that was only loaded, read, or checked by unit tests has a loaded contract, not live acceptance. If its generated launch, doctor, drive, evidence, and cleanup sequence has not run, report it as a draft with the precise blocker.

## 5. Record the earned result

Use the ledger's locked writer. Import `appendLedgerEntry` and `defaultLedgerPath` from the installed package's `dist/features/verification-ledger/index.js`. Resolve the installed package root using native discovery. `kind` names the workflow that ran the check, for example `fix-ci`. Call `appendLedgerEntry(defaultLedgerPath(), entry)` with `ts`, `kind`, `ref`, `sha`, `verdict`, and retained evidence paths. The writer owns header creation, locking, and cell sanitization. Never append raw rows or hard-code a state directory.

Record `live-ui-verified` only for an exercised real UI, `unit-test-verified` for an executed test suite, and `type-check-only` for build, lint, or typecheck alone. Describe a live CLI or API journey precisely rather than calling it a UI run. Use `verifier-failed` for a failed verification and `verifier-blocked` for an unmet prerequisite. Nothing runnable earns no positive row. Never claim a check ran when it did not.

Hand future command, feature, or driver drift to `maintain-verification-skill`. State the canonical verification path, what ran, what remains uncovered, and where the retained proof lives.
