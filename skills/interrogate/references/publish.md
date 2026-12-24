# Publishing findings as inline review comments

`scripts/pr-inline-review.mjs` turns the findings of one interrogation into one pull request review with `event: COMMENT`.
It writes only with `--post`, `--approved <payloadSha256>` from the trial, and `OMC_PR_INLINE_PUBLISH=1`. Without the switch, `--post` exits with code 2 and calls no `gh`.

## Input

A JSON file with `verdict` (text), `reviewedSha` (the commit the review ran at: the HEAD recorded in Phase 1 of the interrogation) and `findings` (a list). Each finding has `severity` (`blocker`, `major` or `minor`) and `claim`.
The other fields are optional text: `location`, `command`, `actualOutput`, `expectedOutput`, `intendedBehavior`.
`reviewers` is a name or a list of names. A missing field is left out of the comment.

## Placement

- `location` is `path:line` or `path:start-end`, with `path` relative to the repository root. An absolute path under the working directory is made relative to it, with either separator; the local root is not sent, and it is cut from `command`, `expectedOutput` and `actualOutput` too. Anything else has no line and goes to the summary as `no line`.
- The line map comes from the combined diff of the pull request, `gh pr diff <n>`, the same diff GitHub places review comments on. `--patch` is not used: it returns one patch per commit, with hunk numbers relative to each commit's parent. A line can carry an inline comment when it is an added or a context line of a hunk, on the new side (`RIGHT`).
- A finding inside the diff is an inline comment. A finding outside it goes to the review body with the reason `outside the diff`.
- A range is an inline comment only when every line of it is in the diff; it is sent with `start_line` and `line`.
- `REVIEW.md` at the repository root may list globs under `## Skip`, one per line, optional `- ` bullet and quotes. `*` crosses `/`, `?` is one character, `[abc]` is a class, and a trailing `/` covers a directory and everything under it. A finding on a skipped file is left out of the review. The globs come from the `REVIEW.md` of the pull request's base branch, read through the API at the base commit; the checkout's own file is not read. A base without the file skips nothing. When the globs leave out every finding, the script warns on stderr.

## Head check

The line numbers are those of the PR head. Before anything is scanned or sent, the script requires that `reviewedSha` is present and equals the `headRefOid` of the pull request, that `git rev-parse HEAD` equals `headRefOid`, and that no reviewed file has an uncommitted change. A review of an older commit than the PR head is refused: the head is reviewed again first. A reviewed file is one in the PR diff or named by a published finding; the change is read with `git diff --name-only HEAD` and `git ls-files --others --exclude-standard`. A difference stops the run with exit code 1 and sends nothing. Trial mode runs the same check.

## Approval

The trial prints `payloadSha256`: the SHA-256 of the exact JSON payload that would be sent, `null` when nothing is new. `--post` requires `--approved <payloadSha256>` and recomputes the payload from the same findings file and the current state of the PR. It writes only when the hash matches. A new PR head, edited findings, or a change in which findings are already on the PR changes the payload: the run stops with exit code 1 and sends nothing, and the trial is run again.

## Outbound gate

Each text that would be sent is scanned before its marker is added: the inline bodies, each summary item and the review header.
The rules are those of `omc public-check`: the `publicBoundary` section of `.omc-config.json` in the Claude config directory.
A credential or private-path hit, a configured marker, or a scan that throws stops the run with exit code 1. The matched text is never printed; the message names the finding number and the field (`claim`, `command`, `location`, `reviewers`, `verdict`).

## Marker and re-runs

Each comment and each summary item ends with `<!-- omc-interrogate:<fingerprint> -->`.
The fingerprint is the first 16 hex characters of `sha256(path + normalized claim)`; the claim is lower-cased and its whitespace collapsed.
A finding whose fingerprint is already in a comment or review body of the pull request is counted as `persistent` and is not posted again.
A finding that repeats an earlier one of the same run (same path and claim) is counted as `duplicates` and is not sent again, even when its line differs.
When no finding is new, nothing is written and the script reports `posted: false`.

## Comment content

An inline comment holds the severity and claim, then the reproduction: the command, the expected output, the actual output and the intended behaviour.
A `Reviewers` line names the reviewers who returned the result. The verdict sits in the review header.

## Failed write

The write is one `gh api repos/<owner>/<repo>/pulls/<n>/reviews --method POST --input <file>` call. It is not retried.
If that call fails, the script says `write state unknown`. Whether GitHub applies a review with a `comments` array all at once was not verified here, so a failed call may still have posted some comments. Check the pull request comments before running the publication again.

## Not verified

- Atomicity of one review call with a `comments` array.
- Behaviour of `gh pr diff` for quoted or unusual file names: the line map reads the plain `+++ b/<path>` header.
