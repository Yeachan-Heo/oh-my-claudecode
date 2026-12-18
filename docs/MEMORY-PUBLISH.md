# Publishing OMC memory

OMC can publish its project memory to three outside notebooks: an Obsidian vault, a gbrain brain and a Notion database. Nothing leaves the
disk unless publishing is switched on, and each notebook has its own switch.

**Plaintext warning.** Obsidian notes are plain Markdown, and the gbrain and Notion copies are plain text too. Anything synced by the
vault's sync service or by the Notion workspace is visible to whoever can read it. Review the destination before you switch a sink on.

## Switches

| Variable | Effect |
|---|---|
| `OMC_MEMORY_PUBLISH=1` | Turns queueing on. Stored wiki pages and new project notes are queued for every sink that is switched on. |
| `OMC_MEMORY_PUBLISH_EXCLUDE` | Comma-separated project paths or names that are never queued. |
| `OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT` | Absolute path of a vault. Setting it switches the Obsidian sink on. |
| `OMC_MEMORY_PUBLISH_GBRAIN=1` | Switches the gbrain sink on. `OMC_GBRAIN_BIN` (default `gbrain`) and `OMC_GBRAIN_SLUG_PREFIX` (default `omc`) configure it. |
| `OMC_MEMORY_PUBLISH_NOTION=1` | Switches the Notion sink on. `OMC_NOTION_TOKEN` (an `ntn_` or `secret_` integration token), `OMC_NOTION_DATABASE_ID` (a database id or URL) and `OMC_NOTION_AUTO_CREATE_PROPERTIES` (default `true`) configure it. |

The token is never written to a log.

## How entries move

A stored wiki page or a new project note becomes one file in `<omc state>/memory-publish/queue/`. A detached drain process publishes
the queue to each sink. A sink that fails is retried up to 5 times with a wait of 1, 2, 4 ... seconds (at most 60 s; a `Retry-After`
hint is honoured up to 5 minutes). An entry that still fails is dropped and logged. The queue keeps 1000 entries per project; the oldest
is dropped past that. A sink that Notion or gbrain refuses (a bad token, a missing binary) stops, and its entries stay queued.

Run the drain yourself with `omc memory publish drain`.

## Obsidian

```bash
omc memory publish obsidian --vault /abs/path/to/vault --source laptop [--pages auth.md,billing.md]
```

Notes go to `<vault>/OMC/<source>/<page>.md`. The vault must contain a `.obsidian` directory, and `OMC/` must not be a link. A note that
already exists is always skipped, so edits made in Obsidian are kept. The body sits in a fenced block, so embeds and links in it stay
inert. Without `--pages` every page of the project is published; at most 100 pages per call.

## gbrain

Each page is written with `gbrain put <slug>` under `<prefix>/obs/<source>/<key>`, after the project page `<prefix>/projects/<name>-<8 hex>`
that it links to. A page that is already in the brain is left as it is, and `--force` is never passed.

To take gbrain pages into the project wiki, use the import:

```bash
omc memory import --from gbrain                       # preview only
omc memory import --from gbrain --apply               # up to 50 pages
omc memory import --from gbrain --apply --limit 200   # up to 200 pages
omc memory import --from gbrain --apply --all         # every new page
```

Pages under the publish prefix are never read. The import records each page in `<omc state>/memory-import/gbrain.json`, so a repeat run
takes the next pages. Pages imported this way are written through the wiki, so with `OMC_MEMORY_PUBLISH=1` they are queued for publishing too.

## Notion

Each page becomes one row of the database, keyed by an `Export Key` property (`<source>:<key>`). A row that already exists is left alone.
The database must be shared with the integration. With `OMC_NOTION_AUTO_CREATE_PROPERTIES` on (the default), the missing properties are
added on the first run; the properties are `Export Key`, `Type`, `Project`, `Concepts`, `Sources` and `Created`. Requests are spaced at
least 334 ms apart, and a body longer than 100 blocks is sent in batches.

## Disconnect

Unset the switches and restart nothing: nothing is queued while `OMC_MEMORY_PUBLISH` is off. Notes, pages and rows already published stay
where they are; remove them in the notebook itself.
