---
name: discipline
description: Turn discipline mode on or off. Its gates ask for a plan before code, a check before "done", a review after a change and a root cause before a fix.
disable-model-invocation: true
level: 2
---

# Discipline

Discipline mode is off by default. It adds advisory gates and one Stop gate: when the last edit has no passing check after it, a completion claim is blocked, at most three times for that edit.

## Switch

- `omc discipline on` writes `~/.omc/discipline.json` with `enabled: true`.
- `omc discipline off` writes `enabled: false`.
- `omc discipline status` prints the state.
- `OMC_DISCIPLINE=1` turns it on and `OMC_DISCIPLINE=0` turns it off for one shell or session; the variable wins over the file.

## What it does

- Session start adds a `<discipline>` block with the seven gates: plan (skill `plan`, `deep-interview`), verify (`verify`), review (`review`), response to review, root cause (`trace`, load through `skill-router`), knowledge work (`remember`, load through `skill-router`), and comparison by criteria.
- After a successful Edit, Write, MultiEdit, notebook edit or edit_file call that writes code (not a Markdown, reStructuredText, AsciiDoc or text file, and not a file under `.omc` outside a team worktree), the session counts an edit.
- After a successful test, lint or typecheck command run directly (no pipe, `||`, `;` or `&&`), a passing `omc check`, `omc finalize run` or `omc ralph verify`, or a Stop whose auto-check test run passes all its tests with no tree left unresolved and no earlier Stop's test still failing, the session counts a passing check. An `omc check` passes only when its last line is `omc check: passed.`; a run with no changes, a docs-only change, a timeout, a failure or an unknown result does not count.
- The Stop gate blocks a completion claim (English, Russian or Korean) while an edit has no passing check after it.

## Steps

1. Run `omc discipline on` and restart the session so the directive loads.
2. Work as usual. When you finish an edit, run the project's check command directly and read its output.
3. If the Stop gate blocks, run the check the block names, then state the result with its output.
4. For a quick task, run `omc discipline off` or set `OMC_DISCIPLINE=0`.
