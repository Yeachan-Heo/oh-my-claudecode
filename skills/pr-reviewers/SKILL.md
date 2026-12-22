---
name: pr-reviewers
description: "Rank reviewers for a pull request from CODEOWNERS, maintainer routes and path history, then request one reviewer only after the user agrees. Manual; needs OMC_PR_REVIEWERS=1 and an authenticated gh."
argument-hint: "[PR URL]"
aliases: []
metadata:
  credits:
    reviewer-ranking: loopx
    license: Apache-2.0
disable-model-invocation: true
---

# PR Reviewers

Recommend who should review a pull request and, with consent, request exactly one reviewer. The script ranks and writes; the user decides. A review request is written only with `--execute`, and only after the user has agreed to the named reviewer in this conversation.

## Gate

- The script refuses to run unless `OMC_PR_REVIEWERS=1` is set. If it is not set, say so and stop.
- `gh` must be installed and authenticated, with permission to request reviewers on the repository.

## Procedure

1. Rank from the local checkout. This only reads:

   ```sh
   node "${CLAUDE_PLUGIN_ROOT:-${OMC_PLUGIN_ROOT}}/scripts/reviewer-plan.mjs" plan \
     --repo-path <checkout> --base-ref <base> \
     [--exclude-reviewer <login>]... [--identity-map-json <file>] [--maintainers-json <file>]
   ```

   - `--identity-map-json`: a JSON object from commit e-mail to GitHub login. Only mapped history authors can be recommended.
   - `--maintainers-json`: `{"routes":[{"path_prefix":"src/","primary":["login"],"fallback":["login"]}]}`. The most specific prefix applies; an empty prefix is the repository-wide fallback.

2. Show the user the candidates with their score and reason codes. Report any `codeowners_pattern_unsupported` diagnostic: that CODEOWNERS line was skipped, so its owners are not in the ranking. Report any `codeowners_owner_unsupported` diagnostic: that owner (a team or an e-mail address) is not in the ranking; the other owners of the line still are.
3. Preview the request. This makes no write:

   ```sh
   node "${CLAUDE_PLUGIN_ROOT:-${OMC_PLUGIN_ROOT}}/scripts/reviewer-plan.mjs" request --pr <PR URL> \
     --repo-path <checkout> --base-ref <base> [same options as plan]
   ```

3a. `request` ranks from the checkout, so `<checkout>` must be the head of the pull request: check out its branch first (`gh pr checkout <PR URL>`). When HEAD is another commit, the result is `head_mismatch` and nothing is written.

4. Ask the user to confirm the named reviewer. Run the same command with `--execute` only after a clear yes in this conversation.

## Results

- `requested_verified`: the reviewer is in the pull request's review requests.
- `commented_verified`: GitHub refused the request with HTTP 403 or 404, so one comment mentioning the reviewer was posted and is visible.
- `already_requested`: a person has already been asked or has reviewed (a bot review does not count), or a fallback comment this script posted for any reviewer already asks for the review. Nothing was written.
- `no_candidates`: every ranked candidate was excluded.
- `request_failed` or `request_unverified`: report the status and stop. Do not retry the write and do not post another comment.
- `head_mismatch`: the checkout is not the pull request's head. Check out the pull request and run the command again.

## Rules

- One reviewer per pull request. Do not add more.
- The comment is posted only after a confirmed 403 or 404. Network errors, unknown errors and rate-limit 403s never trigger it.
- Ranking is evidence about ownership and familiarity. Commit count alone is not authority to review or consent to review; say so when the user asks why someone ranks first.
- This skill grants no publishing rights. Each request needs the user's agreement above.
