# Notes verification map example

This is an illustrative map for a fictional Notes app. `control-notes`, `notes`, the URL, selectors, and data below are examples, not commands or facts discovered in the target repo. Do not run or copy them as target verification. Replace them with the app's observed commands and handles.

Read the index before driving the app, then use the matching feature file as the recipe.

## Baseline preconditions

- Launch the example app at `http://127.0.0.1:4173` with a disposable data directory.
- Give each run a separate `NOTES_DATA_DIR` and browser profile. Keep its evidence outside both.
- Seed `Quarterly plan` with body `Draft budget` and a second note titled `Grocery list`.
- The example assumes that the fictional `control-notes` driver and `notes` CLI are available.
- Run `control-notes doctor`. Require the owned process, expected URL, data directory, usable readiness, test identity, and build revision.
- Never drive an instance that this verification run did not start.

## Driving conventions

- Start each recipe from the baseline unless its prerequisites say otherwise.
- Prefer accessible roles and names over DOM position.
- Run the illustrative browser actions through `control-notes browser`.
- Run the illustrative terminal actions through `control-notes cli -- <command>`.
- Wait for the asserted state, not a fixed delay.
- Restore seeded data after a mutation. Keep proof artifacts through cleanup.

## Evidence and blocked paths

- Capture the user action and resulting state, not only the final screen.
- UI evidence includes an accessible-state snapshot and a screenshot with the app identity visible.
- CLI evidence includes the command, stdout, stderr, and exit code.
- Mutation evidence includes a second read-only user view of the stored value.
- Record the feature ID and entry point with every artifact.
- Report an unreachable path with the attempted command and unmet prerequisite.
- A skipped entry point is not verified through a different path.

## Feature entry contract

Each feature file starts with an H1 and its user-visible purpose. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs and behaviors.
2. `How to get to it (user POV)` lists each user entry point.
3. `Driving it with <harness>` gives prerequisites, then pairs each action with an exact command and observable result.
4. `Gotchas` records traps and missing prerequisites.

Keep implementation details out of the map. Name user paths, stable handles, required state, commands, and observable proof.

## Features

- [Create a note](./create-note.md) covers toolbar, keyboard, and CLI creation, cancellation, persistence, and cleanup.
- [Search notes](./search.md) covers toolbar, keyboard, and CLI search, including matching, empty, and clear states.
