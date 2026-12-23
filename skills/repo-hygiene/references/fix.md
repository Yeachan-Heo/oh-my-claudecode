# Fix Phase

<!-- Adapted from qwen-code (Apache-2.0), modified; see NOTICE-qwen-code.md. -->

A previous scan job wrote `<workdir>/findings.json`. Apply the accepted fixes as commits on the checkout the workflow has already put on the fix branch, one commit per finding, and write the PR files. Do not re-scan. Trust the findings, but re-verify each finding's evidence before you edit.

The workflow creates the fix branch and records the base SHA before you start. Do not create, switch, or delete branches. You may run only these: `git add`, `git commit`, `git status`, `git diff`, `git log`, `npx tsc --noEmit -p tsconfig.json`, `npx vitest run <touched test files>`, and `npm run lint`. The workflow exports your commits as patch files and a separate job pushes them; you do not push.

## Steps

1. Read `<workdir>/findings.json`. If `fixes` is empty, stop: no branch, no `failure.md`.
2. Select fixes: the most certain, lowest-risk, easiest to explain. Selecting none is valid.
3. If you selected any, HEAD is the base. Do not create a branch.
4. For each selected finding, one at a time:
   a. Re-verify the evidence on this checkout. If it no longer holds, move the entry to `reportOnly` with status `dropped` and append "evidence stale on this checkout" to `minimalFix`.
   b. Make the minimal change. When the fix is testable, add a focused regression test that fails before the fix and passes after it. When no test is possible, the finding needs static proof: every caller, read or write point, or docs-versus-code contradiction, found by search. Without a test or static proof, move the entry to `reportOnly` with status `dropped`.
   c. Verify: `npx vitest run <touched test files>`, `npx tsc --noEmit -p tsconfig.json`, and `npm run lint`. If verification fails and you cannot fix it with confidence, undo this finding's edits with Edit (restore the lines you changed), move the entry to `reportOnly` with status `reverted-verify`, and continue. Never commit a finding whose verification failed. Stage only the paths this finding changed (`git add -- <paths>`), never `-A` or `.`, so a leftover from one finding cannot ride into another commit. If this finding created a file, the granted commands cannot delete it: write its path to `<workdir>/failure.md` and stop.
   d. Commit one Conventional Commit whose subject ends with the finding id in brackets, for example `fix(config): reject empty retry delay [retry-delay]`. Set the status to `committed`. The id in brackets is how a reviewer matches each commit to its finding.
5. After all fixes, run the full gate: `npx tsc --noEmit -p tsconfig.json`, `npm run lint`, and the vitest files for every touched area. If it fails and you cannot fix it, write `failure.md` and stop. Do not leave a half-verified branch.
6. Re-read the full diff as a skeptical reviewer. Look for unrelated changes, speculative abstraction, and leftovers. `git status --short` must be clean. The work directory is outside the checkout, so its files never show there.
7. If at least one commit exists, write `<workdir>/pr-title.txt` as one line in Conventional Commit form, and `<workdir>/pr-body.md`. The body walks each committed finding with its root cause and evidence, and states that each one is a real defect, not style. The workflow posts both files in the job summary; a maintainer opens the pull request.
8. If there are no commits, stay on the base HEAD, leave the scan outputs untouched, and write neither PR file.

Write `findings.json` in its final state, per-finding statuses included, as your last write.
