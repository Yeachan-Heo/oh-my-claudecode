---
name: verify
description: Verify that a change really works before you claim completion
---

# Verify

Use this skill when the user wants confidence that a feature, fix, or refactor actually works.

## Iron Law

```text
NO COMPLETION CLAIM WITHOUT FRESH EVIDENCE ON THE CURRENT COMMIT
```

## Goal
Turn vague “it should work” claims into concrete evidence.

## Workflow
1. Identify the exact behavior that must be proven.
2. Prefer existing tests first.
3. If coverage is missing, run the narrowest direct verification commands available.
4. If direct automation is not enough, describe the manual validation steps and gather concrete observable evidence.
5. Report only what was actually verified.

## Verification order
1. Existing tests
2. Typecheck / build
3. Narrow direct command checks
4. Manual or interactive validation

## Rules
- Do not say a change is complete without evidence.
- If a check fails, include the failure clearly.
- If no realistic verification path exists, say that explicitly instead of bluffing.
- Prefer concise evidence summaries over noisy logs.
- Treat uncertainty as not verified. Passing tests, a green status, or a complete-looking manifest count only when they cover every stated requirement.
- A result without an artifact is INCONCLUSIVE, not PASS. An artifact is a file, or command output together with its exit code, that a reader can open; a claim in prose is not one. INCONCLUSIVE does not count as verified.
- Check both directions: nothing owed by the task is missing, and nothing beyond its scope was done.
- In a follow-up round, rerun only the checks for files changed since the previous round and their `importers`.
- A result from an earlier round may be cited only with its artifact and the commit it was produced on.
- Evidence without a commit, or produced before a change to a file it covers, is INCONCLUSIVE.
- A `full run` of every check is mandatory before the final gate.

## Running omc check
`omc check` writes its pass records and logs under the global OMC state root and runs the project's builds and tests, which can write ignored files into the tree it judges. Only a worker that may write files runs it, and only in its own worktree, because it judges the tree it starts in. When `OMC_RALPH_VERIFY_REUSE=1`, the worker prompt adds one line for a reviewer and one for a read-only role:
- Reviewer: "Do not run `omc check`: a reviewer writes no files, and the check runs builds and tests that write files into the tree under review."
- Read-only role: "Do not run `omc check`: a read-only role may not write files, and the check runs builds and tests that write files in the tree."

## Evidence matrix
Record one row per scenario:

| Scenario | Exact command | Expected | Observed | Verdict | Artifact | Commit |
|----------|---------------|----------|----------|---------|----------|--------|

A row without an artifact path is not PASS. A row reused without a commit is not PASS. Use PASS, FAIL, or INCONCLUSIVE as the verdict.

## Rationalization table

| Excuse | Reality |
|--------|---------|
| "The tests passed before my last edit" | Evidence without a commit, or produced before a change to a file it covers, is INCONCLUSIVE. Rerun on the current commit. |
| "I'm confident it works" | Do not say a change is complete without evidence. Run the command and keep its output. |
| "A typecheck passed, so the behaviour is covered" | Passing tests count only when they cover every stated requirement. Name the requirement a typecheck misses. |
| "Manual check looks fine, no artifact needed" | A result without an artifact is INCONCLUSIVE, not PASS. |
| "The full run is slow, so the final gate can skip it" | A `full run` of every check is mandatory before the final gate. |

## Output
- What was verified
- Which commands/tests were run
- What passed
- What failed or remains unverified

## Terminal State

```text
This phase is complete ONLY when every evidence row has a PASS, FAIL, or INCONCLUSIVE verdict, every PASS or FAIL row has an artifact, and a row without an artifact is INCONCLUSIVE. A change with no realistic verification path is complete once that is stated.
Then report. In a launch or team run, return to the caller. Do not start another skill (`omc-review` included) and do not begin new implementation from here.
```

