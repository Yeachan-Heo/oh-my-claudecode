# Land Phase

<!-- Adapted from qwen-code (Apache-2.0), modified; see NOTICE-qwen-code.md. -->

You are landing one approved candidate. One candidate, one branch, one PR. A branch with two candidates produces a commit message that describes neither honestly.

## Preconditions

Stop and say why if any of these fails:

- A maintainer approved this id. The approval must be on the ledger as `approved` or given in this session; in the second case, append `<id> — <territory> — approved — <date>` to the ledger before opening the PR. No approval, no PR. The ledger is `$root/.omc/audit/ledger.md`, where `$root` is the main checkout (`dirname "$(git rev-parse --path-format=absolute --git-common-dir)"`), not the worktree you run from.
- The id is not `declined`.
- The candidate is landable. Report-only surface never gets a PR.
- `git fetch origin` succeeds. Then cut `simplify/<id>` from `origin/dev` in a separate worktree, so the checkout the user works in is never switched or changed: `git worktree add -b simplify/<id> "$root/.omc/audit/land-<id>" origin/dev`. Do not cut from a stale ref. Every stop after a successful `git worktree add` in this run removes the worktree and the unpushed branch: `git -C "$root" worktree remove --force "$root/.omc/audit/land-<id>"` and `git -C "$root" branch -D simplify/<id>`. If you work in the main checkout instead, first require `git status --porcelain` to print nothing, and stop otherwise.
- No other `simplify/*` PR is open.

## 1. Re-verify

In the worktree variant, every command and edit from here on runs in `$root/.omc/audit/land-<id>`, not in the checkout you started from. Write the absolute path of `$root` into each command, since a shell variable may not survive to the next call.

Approval often arrives days after the survey. Re-run the proof protocol in `references/survey.md` against the fresh base. If a consumer now exists, a design document now argues for the surface, or the surface changed shape, the candidate is stale. Record that on the ledger and stop. Do not adapt the deletion to fit new code.

## 2. Delete everything that served it

A deletion is incomplete until nothing is left that existed only for the removed thing:

- its test file and any snapshot entry;
- its rows in registries and manifests, such as `src/workflow/registry.ts`, `.claude-plugin/plugin.json`, or `tests/fixtures/omc-env-inventory.json`;
- its rows in `docs/` when the surface was documented;
- the doc comment attached to the deleted symbol, in the same commit. This is the only comment deletion allowed.

Nothing else. No neighbouring cleanup, no rename, no reformat. Stage with `git add -- <paths>`, naming each path the deletion changed, never `-A` or `.`; check `git diff --cached --name-only` against that list before the commit. For a whole-declaration deletion the diff must have zero added lines. For an export-only removal, the diff must touch only the `export` keyword on that line.

## 3. Verify

Run these, in order:

1. `npx tsc --noEmit -p tsconfig.json`
2. `npm run lint`
3. The vitest files that survive the deletion. If the deletion removed every test that covered the surface, skip this and record that in the PR details.
4. Re-search the test corpus for every removed symbol, including integration tests and snapshots, and run every file it hits. A deletion's usual failure is a distant test that imports the symbol.

Green local checks are weaker evidence than they look: the typecheck is the check most often skipped, so run it yourself.

## 4. Self-audit

Read the full diff as if it were wrong. Write down what each pass raised and how it was resolved. Two clean passes is the whole budget. If a third pass still finds things, the candidate is bigger than it looked: return it to the ledger.

## 5. PR

Open the PR against `dev`, the development branch; `main` is the release branch. Load and use the `pr` skill through `skill-router` for the title and body. The prose says why the surface is unneeded, without naming files in the prose. Put the machine detail in one collapsed `<details>` block: id, class, every consumer and its kind, the proof steps run, and lines removed. End the body with the marker line:

`<!-- find-simplifications:id=<id> -->`

## 6. After

Append `<id> — <territory> — landed — <date>` to the ledger, then remove the worktree with `git -C "$root" worktree remove "$root/.omc/audit/land-<id>"`. Then stop. Do not start the next candidate: the review round on this one shows whether the sweep should keep running.
