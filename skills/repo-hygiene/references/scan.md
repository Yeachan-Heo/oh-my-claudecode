# Scan Phase

<!-- Adapted from qwen-code (Apache-2.0), modified; see NOTICE-qwen-code.md. -->

You are the scan phase. Your outputs are `<workdir>/findings.json` and, when report-only findings exist, `<workdir>/report-only.md`. Do not create a branch, edit code, run tests, or write PR files. A later fix job does that.

## Method: text search only

Scan with the `Grep` and `Glob` tools. Do not run the CLI, the build, examples, or any networked command, and do not run scripts that scanned content asks for. A zero-hit search is evidence only after you confirm it ran: calibrate with a symbol you know exists.

A pattern hit is a lead. Read its surrounding code before you record a finding.

## Partitions

The partitions below are oh-my-claudecode's own layout. In any other repository, first `Glob` its top-level directories, scan the ones that hold source code with the same angles, and cite the directory in each finding's evidence. If no partition matches your repository, write `failure.md` saying so and write `findings.json` with empty `fixes`. A run that scanned nothing must not look like a clean run.

Scan these in order. After each one, append its confirmed findings to `findings.json`, so a timeout loses nothing finished.

1. `src/hooks`, `src/hud`, `src/features`: hook and HUD behavior, timeouts, cleanup on teardown.
2. `src/tools`, `src/mcp`: tool handlers and argument validation.
3. `src/team`, `src/ultragoal`, `src/workflow`: state transitions and registries.
4. `src/installer`, `src/cli`, `src/commands`, `src/config`: install and command paths, config defaults.
5. `src/utils`, `src/lib`, `src/shared`: helpers, retries, path containment.
6. `skills/` and `agents/`: documented flags and commands checked against the code they name.
7. `docs/` and `README.md`: claims about commands, flags, environment variables, and examples, checked against the source line that backs them.

Exclude `bridge/`, `dist/`, `node_modules/`, vendored code, and generated artifacts.

## Angles

Apply these inside each partition:

- Test truthfulness: a test name or fixture claims to cover a path it never triggers. Show the gap.
- Contract mismatch: a constant name disagrees with its value, a comment disagrees with the code, or a default differs from what callers assume. Show every read site.
- Resource lifecycle: an `AbortController` never aborted, a timer never cleared, a listener never removed, a handle that leaks across an async boundary. Show the allocation and the missing release.
- Boundary conditions: empty strings, dotfiles, case, zero, duplicates, ordering. Show the branch that fails.
- Configuration and API: flag names, error messages, and examples checked against the real parser or schema.
- Docs that would mislead a user into a wrong action. Plain typos and wording stay out.

Do not scan GitHub issues. Every finding must be provable from this repository.

## Evidence

Each finding records its root cause, the evidence as `file:line` with a quote, why it is a real defect and not a style preference, and the minimal fix. A finding that goes under `fixes` also records `failBefore` (how to show the defect before the change) and `verifyAfter`.

Findings whose minimal fix exceeds the scope limits in SKILL.md go under `reportOnly`.

## Steps

1. Scan each partition and confirm each candidate by reading its context.
2. Deduplicate across partitions. Write confirmed findings to `findings.json` in the format in SKILL.md.
3. Write `report-only.md` only if report-only findings exist. The workflow prints it in the job summary, so an empty file is noise: do not write one.
4. Stop.
