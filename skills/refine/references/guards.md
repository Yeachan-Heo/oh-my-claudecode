# Guards

Guards are checks on the artifact that run next to the critic's criteria. Record each check in `guards.md` in the run directory. Each copy's results go under `## round-N`.

## Choosing checks

Choose checks that can really run: the repository's tests, link checks, rendering at desktop and narrow width, or a user-supplied acceptance command.

## Results

- `pass`: the check ran on this artifact state and succeeded.
- `fail`: the check ran and failed.
- `unverified`: the check did not run or cannot run: a missing tool, an unavailable source, or a state that cannot be reproduced. Never `pass`.

Label human or model judgments as such.

## Code-change worktree

The checked state is the state on disk, not the last commit. The user's uncommitted changes and untracked files are part of the artifact, so the worktree must contain them.

1. `git worktree add --detach <run-dir>/<name> HEAD` from the user's repository, where `<name>` is `baseline` or `round-N`.
2. Run `git diff --binary HEAD` in the user's checkout (read-only) and apply its output in the worktree with `git apply --binary --allow-empty`; `--allow-empty` accepts an empty diff, such as only untracked files changed or everything already committed.
3. Copy each path from `git ls-files --others --exclude-standard` into the worktree at the same path, except paths under `<getOmcRoot()>/artifacts/refine/`, where the run directory lies.
4. Check that `git status --porcelain --untracked-files=all` in the worktree lists the same paths as `git status --porcelain --untracked-files=all` in the checkout, ignoring `<getOmcRoot()>/artifacts/refine/`. Pass `--untracked-files=all` in both places: by default git folds an untracked directory into one entry, such as `?? .omc/`, so its files would escape this comparison.

Do not run `git stash` or `git commit`, and do not change the branch, index or files of the user's checkout. If the state cannot be reproduced exactly (for example, a binary change `git apply` rejects, or a file that cannot be copied), every check that depends on it is `unverified`.

When the run ends, remove every worktree it created with `git worktree remove --force <dir>`, except the best copy's. Keep that one and name its path and its removal command in the report.

## Fixing a fail

Record in guards.md the names of the failing tests or errors of each baseline `fail`. A `fail` is fixable when that guard was `pass` on the baseline, or when it failed on the baseline and the copy fails a test or error that the baseline record does not list. The executor fixes only fixable `fail` guards. On a guard that failed on the baseline, it fixes only the failing tests or errors that the baseline record does not list. A `fail` already present on the baseline is a found state, provided the copy adds no new failing test or error: report it. The copy still never gets `pass`, but the baseline failure does not keep the loop running. When every copy has a `fail` guard, the report gives the copy with the highest aggregate and names its failed guards.

Never change a test or an acceptance command to make a check pass. If a check fails because of its setup (a missing dependency, a wrong working directory), fix the setup and run the check again. If the setup cannot be fixed, record the check as `unverified`, because it did not test the artifact.

A document copy with relative links is checked where the copy has the same path layout as the original (the same relative position to every linked file), so the check measures the copy and not its location.

## Copy verdict

The copy's verdict is set by its guards, whatever the script printed:

- `fail` when any guard is `fail`;
- `unverified` when no guard is `fail` and any guard is `unverified`;
- otherwise the script's verdict.
