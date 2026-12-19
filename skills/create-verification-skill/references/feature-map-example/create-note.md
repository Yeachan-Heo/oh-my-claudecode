# Create a note

This fictional Notes example shows how to verify creation through browser and CLI entry points, cancellation, and persistence. Its commands and selectors are illustrative, not target-repo facts.

## Sub-features

- `create-open` opens a blank editor from each browser entry point.
- `create-save` persists a title and body.
- `create-cancel` discards an unfinished browser draft.
- `create-cli` creates the same note shape from the terminal.

## How to get to it (user POV)

- Choose the `New note` button in the browser toolbar.
- Press `n` while focus is outside an editable field.
- Run `notes create --title <title> --body <body>` in a terminal.

## Driving it with control-notes

Preconditions:

- The example app is healthy at `http://127.0.0.1:4173`.
- No note is titled `Release checklist`, `Discard me`, or `CLI note`.
- `control-notes doctor` identifies this run's expected build and disposable data directory.
- Evidence goes to `artifacts/create-note/`, outside the disposable data directory and browser profile.

- **Toolbar entry.** Run `control-notes browser click --role button --name "New note"`. A form named `Note editor` appears with focus in the `Title` textbox.
- **Enter content.** Run `control-notes browser fill --role textbox --name "Title" --value "Release checklist"` and `control-notes browser fill --role textbox --name "Body" --value "Tag and publish"`. The `Save note` button becomes enabled.
- **Save note.** Run `control-notes browser click --role button --name "Save note"`. A status named `Note saved` appears, and the heading reads `Release checklist`.
- **Confirm persistence.** Run `control-notes browser click --role link --name "All notes"` and `control-notes browser click --role link --name "Release checklist"`. The editor shows both saved values. Capture that state before leaving it.
- **Keyboard entry.** Return to `All notes`, focus the page outside an editable field, and run `control-notes browser press --key "n"`. A blank `Note editor` appears without inserting text into a field.
- **Cancel draft.** Run `control-notes browser fill --role textbox --name "Title" --value "Discard me"` and `control-notes browser click --role button --name "Cancel"`. The list returns and has no `Discard me` link.
- **CLI entry.** Run `control-notes cli -- notes create --title "CLI note" --body "Created from terminal" --format json`. Require exit code `0` and stdout with the new note ID and title. Retain stdout and stderr.
- **Cross-check CLI persistence.** Reopen `CLI note` from the browser list. Assert the saved title and body, then return to `All notes`.
- **Proof.** Retain the action transcript and persisted-value observations. Run `control-notes browser snapshot --aria --path artifacts/create-note/list.aria.txt` and `control-notes browser screenshot --path artifacts/create-note/list.png`. The list artifacts show both saved notes and no canceled draft.

## Gotchas

- Pressing `n` while a textbox has focus types the character instead of opening the editor.
- Titles are trimmed on save. Assert the persisted title, not only the draft value.
- A save status alone does not establish persistence. Reopen the note.
- Missing fixture data blocks the affected journey. Do not reduce its assertions.
- Remove only notes and disposable state owned by this run. Keep proof artifacts and confirm they survive cleanup.
