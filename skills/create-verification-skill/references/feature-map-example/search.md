# Search notes

This fictional Notes example verifies title and body search, opening a result, and the difference between no matches and unavailable search. Its commands and selectors are illustrative, not target-repo facts.

## Sub-features

- `search-open` opens search from each browser entry point.
- `search-match` finds title and body matches without changing note data.
- `search-open-result` opens a matching note in the editor.
- `search-empty` shows a completed empty result for an absent query.
- `search-clear` removes the query and restores recent notes.
- `search-cli` returns the same matching notes in the terminal.

## How to get to it (user POV)

- Choose the `Search` button in the browser toolbar.
- Press `/` while focus is outside an editable field.
- Run `notes search <query>` in a terminal.

## Driving it with control-notes

Preconditions:

- The example app is healthy at `http://127.0.0.1:4173`.
- Disposable data includes `Quarterly plan` with body `Draft budget` and `Grocery list` without either search term.
- `control-notes doctor` identifies this run's expected build and disposable data directory.
- Evidence goes to `artifacts/search/`, outside the disposable data directory and browser profile.

- **Toolbar entry.** Run `control-notes browser click --role button --name "Search"`. A dialog named `Search notes` appears with focus in its searchbox.
- **Keyboard entry.** Close the dialog, focus the page outside an editable field, and run `control-notes browser press --key "/"`. The same dialog appears without inserting a slash into a field.
- **Title match.** Run `control-notes browser fill --role searchbox --name "Search notes" --value "quarterly"`. The completed `Search results` list contains `Quarterly plan` and excludes `Grocery list`.
- **Proof.** Capture the query action and completed result. Run `control-notes browser snapshot --aria --path artifacts/search/results.aria.txt` and `control-notes browser screenshot --path artifacts/search/results.png`. Both identify the app, query, and matching note.
- **Body match.** Run `control-notes browser fill --role searchbox --name "Search notes" --value "budget"`. `Quarterly plan` remains visible with a body-match excerpt.
- **Open result.** Run `control-notes browser click --role link --name "Quarterly plan"`. The dialog closes, and the editor shows the expected title and body.
- **Empty state.** Reopen search and run `control-notes browser fill --role searchbox --name "Search notes" --value "volcano"`. Require a completed status named `No matching notes`, not a loading or error state.
- **Clear query.** Run `control-notes browser click --role button --name "Clear search"`. The searchbox is empty, and `Recent notes` replaces the result list.
- **CLI match.** Run `control-notes cli -- notes search "quarterly" --format json`. Require exit code `0` and one result titled `Quarterly plan`.
- **CLI miss.** Run `control-notes cli -- notes search "volcano" --format json`. Require exit code `0` and stdout `[]`. Retain both CLI transcripts and stderr.
- **Read-only effect.** Reopen each seeded note from the list and confirm its title and body are unchanged.

## Gotchas

- Pressing `/` inside the editor or searchbox inserts text instead of opening search.
- Results are debounced. Wait for completed results or the empty status, not a fixed sleep.
- Archived notes are excluded unless the user enables `Include archived`.
- The CLI defaults to human-readable output. Use the recorded JSON flag for assertions.
- Opening a result changes browser state. Reopen search before another query.
- Missing seeded notes block the journey. Record the prerequisite instead of accepting no results.
- Clean run-owned query state and instances, but retain proof artifacts after teardown.
