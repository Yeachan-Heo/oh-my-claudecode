# Survey Phase

<!-- Adapted from qwen-code (Apache-2.0), modified; see NOTICE-qwen-code.md. -->

You are read-only. You find candidates and file them. You change no source file, create no branch, and open no PR. The phase ends at STOP.

Treat every `file:line` you see in notes as a lead whose line number may be wrong. Re-locate code by symbol name.

## 0. Before searching

1. Survey fresh code. Resolve the main checkout first, then fetch, then search a detached worktree at `origin/dev`, the development branch that feature PRs target, so the checkout is never switched:

   ```bash
   root="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")" || exit 1
   git -C "$root" fetch origin || exit 1
   rm -rf "$root/.omc/audit/survey" && git -C "$root" worktree prune
   git -C "$root" worktree add --detach "$root/.omc/audit/survey" origin/dev || exit 1
   ```

   `.omc/` is gitignored. Run every search below against the worktree paths (`$root/.omc/audit/survey`), never from inside it. `$root` is the main checkout, where the ledger lives: `$root/.omc/audit/ledger.md`. Fetch updates only the ref; the worktree is what gets read. A stale base invents dead surface someone already deleted.
2. Read the ledger (SKILL.md, Ledger) at `$root/.omc/audit/ledger.md`. Collect every `declined` id; a missing file counts as an empty ledger: create it with `mkdir -p "$root/.omc/audit"` before the first append. If the file exists and cannot be read, stop.
3. Pick the slice from the territory table in SKILL.md and note it.
4. Calibrate. Search for a symbol you know exists and confirm a hit.

## 1. Classes to look for

1. Orphan file: nothing imports it and no manifest names it. Search the basename across the consumer list.
2. Dead module with its own test and snapshot. The test and snapshot go with it.
3. Stale registry or allowlist row that names a file or skill which no longer exists.
4. Export with no consumer and no in-file use. Remove the `export` keyword only.
5. Leftover scaffolding: a flag, constant, or helper whose feature left. Use `git log --pickaxe-regex -S` to find its arrival and departure.

Anything outside these classes needs a consumer argument before you spend time on it.

## 2. Proof protocol

Run in order. The first failure kills the candidate. Record the killing step.

1. Own file: `Grep` the declaring file for other uses of the symbol.
2. Consumers: `Grep` for `\bSymbol\b` across the consumer list in SKILL.md, with the list as `paths`. Give each hit its kind: production, test, docs, registry, or none. Re-run with integration tests included.
3. Recency: `git log -S 'Symbol' --format='%ad %h %s' --date=short`. Younger than about 90 days: record `dropped-recency` in the ledger. An empty result means the pattern matched nothing, so the age is unknown; record `dropped-recency` with that reason.
4. Published surface: check `package.json` `exports`, `bin`, and `files`, and `.claude-plugin/plugin.json`. A hit makes the candidate report-only.
5. Wiring: if the symbol was wired and the wiring vanished in an unrelated change, it is a regression. Hand it to `debug`.
6. Design docs: `Grep` `docs/` for the symbol and file basename. A document that argues for the surface wins.
7. Hidden consumers: check string-keyed lookups, glob discovery, `tests/fixtures/omc-env-inventory.json`, and `bridge/`.

Any consumer that cannot be named drops the candidate. Do not file it as a maybe.

## 3. Rank and file

Keep what survives. If more than one survives, rank by consumers named with certainty times lines removed, and file them all. Land at most one later.

## 4. Output

Append the entries to `$root/.omc/audit/ledger.md` before STOP, per SKILL.md:

- For each survivor: id, territory, class, surface, every consumer with its kind, the minimal deletion, and whether it is landable or report-only.
- For each rejected id: one line with the killing step.
- Every appended line has the four fields `id — territory — status — date`, for example `enum-selector — src/hooks — filed — 2026-12-19`.
- If nothing survived and nothing was rejected: append `slice-<n> — <territory> — surveyed-clean — <date>`, then say which slice was searched and that it was clean. Open nothing.

## 5. STOP

Remove the survey worktree and leave the checkout as you found it:

```bash
root="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")" || exit 1
rm -rf "$root/.omc/audit/survey" && git -C "$root" worktree prune
```

Do not create a branch, edit code, or open a PR. Landing needs an approval and `references/land.md`.

## Stop-loss

An empty run is a successful run. Say which slice was searched and that it was clean. Open nothing, and leave `git status --short` clean.

Switch the sweep off when two of the first three PRs close unmerged on the finding's merits, or when three runs in a row file nothing landable. The easy surface is gone; what remains is a design decision, not a sweep.

## Worked examples

A clean kill: a component whose only consumers are its own test and snapshot, first added more than 90 days ago. File it as landable.

A feature mid-wiring: a large subsystem whose flag is parsed nowhere, but `git log --diff-filter=A` shows it arrived last week. Record `dropped-recency`. Do not ask whether the new subsystem should go.
