# Publishing OMC memory

OMC can publish its project memory to three outside notebooks: an Obsidian vault, a gbrain brain and a Notion database. Nothing leaves the
disk unless publishing is switched on, and each notebook has its own switch. The one exception is `omc memory publish obsidian`, which
writes only when you run it.

**Plaintext warning.** Obsidian notes are plain Markdown, and the gbrain and Notion copies are plain text too. Anything synced by the
vault's sync service or by the Notion workspace is visible to whoever can read it. Review the destination before you switch a sink on.

## Switches

A switch is on only at exactly `1`, except the Obsidian switch, which is on for any non-empty vault path.

| Variable | Effect |
|---|---|
| `OMC_MEMORY_PUBLISH=1` | Turns queueing on. Stored wiki pages and new project notes are queued for every sink that is switched on. Without it nothing is queued, and `omc memory publish drain` sends nothing either. |
| `OMC_MEMORY_PUBLISH_EXCLUDE` | Comma-separated project paths or names that are never queued and never drained. An entry is a full path (absolute, or starting with `~/`; symlinks are followed), a folder name such as `secret`, or the last parts of a path such as `work/secret`, which matches every project whose path ends that way. A trailing slash makes no difference. An entry covers the project itself, not projects in folders below it. The main repository counts too: a linked worktree (`git worktree`) and a subfolder of it are excluded when its main repository is named. A subfolder is excluded by its full path in a linked worktree and in the main repository alike. With `OMC_MEMORY=1` the memory of a repository is shared by its linked worktrees, so the full path of a linked worktree excludes that shared memory for the main repository and for every other linked worktree of it. A linked worktree of a bare repository, or of a repository made with `--separate-git-dir`, is not linked to a main worktree in this way, so it excludes only its own checkout. A checkout whose link to its main repository cannot be read (for example when its `.git/worktrees/<name>` entry was removed) is held back while the list has an entry; with an empty list it is published. With `OMC_MEMORY=1` its full path stops publishing for every project, not only for its main repository, since that repository is unknown. A full path whose folder is gone excludes no shared memory, and `omc memory publish drain` warns about it. A full path that cannot be read, for lack of permission or because of a symlink loop, stops publishing for every project. While the list is set, queued items of a project whose folder is gone stay in the queue, because the folder can no longer be compared with the list. `omc memory publish drain` prints a warning that names each full path that does not exist. |
| `OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT` | Absolute path of a vault. Setting it switches the Obsidian sink on. |
| `OMC_MEMORY_PUBLISH_GBRAIN=1` | Switches the gbrain sink on. `OMC_GBRAIN_BIN` (default `gbrain`) and `OMC_GBRAIN_SLUG_PREFIX` (default `omc`) configure it. |
| `OMC_MEMORY_PUBLISH_NOTION=1` | Switches the Notion sink on. `OMC_NOTION_TOKEN` (an `ntn_` or `secret_` integration token), `OMC_NOTION_DATABASE_ID` (a database id or URL) and `OMC_NOTION_AUTO_CREATE_PROPERTIES` (default `true`) configure it. |

The token is never written to a log.

`omc memory publish drain` and `omc memory import` read these switches, their targets and `OMC_MEMORY_PUBLISH_EXCLUDE` from the `env` of your user settings.json, and a value set in the shell wins. Every `omc memory` command also takes `OMC_MEMORY` from there when the shell does not set it, so the drain sends the queue that the hooks fill, and the import, search and export address the memory the hooks use. `omc memory publish obsidian` is a manual command: it writes the pages to the `--vault` you give, when you run it, and it does not check these switches, the exclude list or the vault switch. It still applies the rules under [What never leaves](#what-never-leaves). `OMC_NOTION_TOKEN` is a secret and is not read from there, so export it in the shell before publishing to Notion from the terminal; without it the Notion sink sends nothing, stops with `OMC_NOTION_TOKEN (ntn_ or secret_) or OMC_NOTION_DATABASE_ID is not valid`, and its entries stay queued.

## What never leaves

- Every published title, body, tag and source has the stored secrets, `<private>` blocks and secret shapes masked first.
- Nothing is queued for an off-record session (`OMC_OFF_RECORD=1`, or `OMC_MEMORY=1` while `OMC_OFF_RECORD` is unset), the current one or one that a page names as its source. Queueing and
  `omc memory publish obsidian` also hold an item back when the secret store cannot be read, when its title holds a secret, and, with
  `OMC_PUBLIC_BOUNDARY=1`, when the public boundary rules refuse it or cannot be read.
- A drain refuses an item in one of two ways:
  - Temporary: the current session is off-record, the off-record marker of a source cannot be read, the secret store cannot be read, or the public boundary rules cannot be read or checked.
    The sink stops for this run, its entries stay in the queue and nothing is deleted. The next drain sends them once the cause is gone.
  - Permanent: a source of the item is off-record, its title holds a secret, or a public boundary rule matches it. The sink skips that
    item and logs the reason. Once no sink still names the item, it leaves the queue. A skipped Notion entry whose queue file names a page
    logs that page: `pending` means its create call was in flight, so the page under the key may exist in Notion. The drain does not
    archive it; it stays in Notion until removed there.
- With the security switch `disableExternalLLM` only the Obsidian vault receives entries. The switch is read from the project file
  `.claude/omc.jsonc` of three directories: the one an item was written from, the one a drain runs from (`--project` when given, otherwise the
  current directory), and the root of the project memory. Each of them also counts with its git worktree root. An item the switch holds is not
  skipped: it stays in the queue, the drain goes on with the other items, and a later drain sends it once the switch is off. A later item of the
  same page waits behind a held one, so a page is never written out of order. An item queued before its directory was recorded counts from the
  project root.

## How entries move

A stored wiki page or a new project note becomes one file in `<omc state>/memory-publish/queue/`. With `OMC_MEMORY=1` that state is the
memory state of the project: one queue per project, shared by its linked worktrees, and a folder outside git has its own. The file keeps the
directory it was written from as `cwd`. Saving the memory does not depend on publishing: a missing `customNotes` array or a failed queue write
does not stop the save. A memory location that is refused is a failed queue write: it is logged, and the save still happens.

A detached drain process publishes the queue to each sink. It gets the environment that `childEnv` builds from the process that started
it, and it writes its stderr to `<omc state>/memory-publish/drain.log`. Its role is the lock file `<omc state>/memory-publish/drain.pid`,
which names the pid and the start identity of the drain process. A lock whose pid is dead, or whose pid now belongs to another process,
does not block a new drain. A drain repeats its passes for as long as new queue files appear.

A sink that fails temporarily is retried up to 5 times, with a wait of 1, 2, 4 ... seconds (at most 60 s; a `Retry-After` hint is honoured
up to 5 minutes). After the fifth retry the sink stops for this run. The entry stays in the queue and nothing is deleted. The queue keeps
1000 entries per project; past that the oldest is dropped and the drop is logged.

A sink stops when its configuration is wrong. For Notion that is a 400 on the database query or the property schema, an Export Key
property that is missing and cannot be added, or a token the API refuses (401, 403, 404). For gbrain it is any failure except a refusal
of the page content, and a command that cannot start. The entries stay queued until the configuration is fixed. A refusal of the content
itself (`too_large`, `validation`, `slug`, `content`, `frontmatter`) skips that one entry, and the sink goes on.

For Notion, a block batch that fails archives its page and the entry is retried. While the blocks of a long page are sent, its queue file
names the page; a retry archives that page only when the page is the one the entry was writing. Any other row with the same key is left
as it is, whatever its block count. Before the create call of a page longer than 100 blocks, the queue file names it `pending`. If the answer
to that call is lost after Notion made the page (a timeout, a 502 or a 504), the next attempt archives the page it finds under the key and
creates the page again, so no page cut to its first batch is taken as done.

Run the drain yourself with `omc memory publish drain`. It honours `OMC_MEMORY_PUBLISH` and `OMC_MEMORY_PUBLISH_EXCLUDE`: with publishing
off it prints `published 0, skipped 0` and sends nothing. An item the security switch holds is printed as `<sink> held <key>: <reason>`, and
the command still exits 0; a sink that stops exits 1.

With `OMC_MEMORY=1` a drain reads the queue of the project memory only. An entry a hook wrote with the switch off stays in the queue of the folder it
was written from: for a linked worktree that is the worktree's own `.omc`, which the drain of the project does not read. When that queue is not empty,
a drain run in that folder, or with `--project` set to it, prints its folder, the number of entries and the command to send them:
`OMC_MEMORY=0 omc memory publish drain`, run in that folder. A drain run from another folder, such as the main checkout, does not read that queue
and does not name it. With the switch off, folders outside git share one queue in `~/.omc`, so the printed command sends all of that queue,
not only the entries of its own folder. If the older queue cannot be looked for (for example when the home folder is the filesystem root),
the drain prints one `warning:` line and still drains its own queue, provided the global state root is writable: the source id of this computer is kept there. If it is not writable, set `OMC_HOME` to a writable folder. The `OMC_MEMORY` value must be `0`, not empty.
A shell value, even an empty one, stops the `omc memory` commands from reading `OMC_MEMORY` from settings.json.
An empty value leaves the switch off.
In Windows PowerShell 5.1 and PowerShell 7.4 or earlier, `$env:OMC_MEMORY = ''` removes the variable.
From PowerShell 7.5 (.NET 9), it stays set with an empty value, which leaves the switch off, so use `0` instead.
Set `0` for the session first:
`$env:OMC_MEMORY = '0'; omc memory publish drain`, then remove it with `Remove-Item Env:OMC_MEMORY`, so that later drains take the value from settings.json.

## Obsidian

```bash
omc memory publish obsidian --vault /abs/path/to/vault --source laptop [--pages auth.md,billing.md]
```

Notes go to `<vault>/OMC/<source>/<project>-<8 hex>/<page>.md`. `<project>-<8 hex>` is the project name with 8 hex digits of its full path,
so two projects with one name stay apart. Without `--pages` every page of the project is published, in batches of 100 per run. `--pages`
takes at most 100 names.

The vault must contain a `.obsidian` directory, and `OMC/` must not be a link. A note that already exists is always skipped, so edits made
in Obsidian are kept. The body sits in a fenced block, so embeds and links in it stay inert.

## gbrain

Each page is written with `gbrain put <slug>`. There are two kinds of slug:

- the project page `<prefix>/projects/<name>-<8 hex>`;
- the observation page `<prefix>/obs/<source>/<project>-<8 hex>/<key>`, which links to the project page.

A page that is already in the brain is left as it is: `revision_required` and `idempotency_conflict` count as written. `--force` is never
passed.

## Importing pages from gbrain

```bash
omc memory import --from gbrain                       # preview only
omc memory import --from gbrain --apply               # up to 50 pages
omc memory import --from gbrain --apply --limit 200   # up to 200 pages
omc memory import --from gbrain --apply --all         # every new page
```

`--apply` together with `--dry-run` is refused.

The import is refused before the first `gbrain` call, preview included, when `security.disableExternalLLM` is set in the user config, in the git checkout the command runs in, or in the git checkout that holds the directory given with `--project` (for a submodule, the superproject unless `OMC_STATE_DIR` is set; the directory itself outside git), or when `OMC_SECURITY=strict` is set.

Pages under the publish prefix are never read. The import records each page in `<omc state>/memory-import/gbrain.json`, so a repeat run
takes the next pages, and a page that gbrain changed is taken again.

Each imported page is a wiki page tagged `imported` and `gbrain`, and its `sources` carry the tag `import:gbrain:<digest>` of the gbrain page:

- A page that an earlier import wrote is replaced with the new gbrain content. The `## Update` blocks added to it after the import are kept.
- A page of another origin under the same title (written by hand or by another import) is never touched. The gbrain page is written beside
  it, under the title `<title> (<gbrain slug>)`.
- If that name is also held by a page of another origin, the gbrain page is skipped and recorded as skipped. It is not retried until gbrain
  changes it.
- A gbrain page that is renamed in gbrain is written under its new title. The copy under the old title stays in the wiki.

Five `gbrain get` failures in a row stop the import with exit code 1. The pages taken before that stay taken.

Imported pages are queued like any other wiki page, for Obsidian and Notion. They are not queued for the gbrain sink: the import took them
from gbrain, and a copy sent back would return to the import as a new page.

## Notion

Each page becomes one row of the database, keyed by the `Export Key` property `<source>:<project>:<key>`, where `<project>` is the project
segment described above. A row that already exists is left alone. Rows written under the earlier key format, which had no project segment,
are not recognised and are written again.

The database must be shared with the integration. `OMC_NOTION_DATABASE_ID` takes an id or a database URL. A URL with a title before the id
works: the id is read from the end of the last path segment.

With `OMC_NOTION_AUTO_CREATE_PROPERTIES` on (the default), missing properties are added on the first run. The properties are `Export Key`,
`Type`, `Project`, `Concepts`, `Sources` and `Created`. With it set to `false`, a database without `Export Key` stops the sink. Requests are
spaced at least 334 ms apart, and a body longer than 100 blocks is sent in batches.

## Checking the setup

```bash
node scripts/probe-memory-publish.mjs
```

The probe reads the switches the way the worker does and makes read-only calls: the Notion database, one gbrain listing row, and the
Obsidian marker directory. It prints one `ok` or `fail` line per check and exits 1 when any check fails. It fails `publish` when
`OMC_MEMORY_PUBLISH` is not `1`. It fails Notion when `Export Key` is missing and `OMC_NOTION_AUTO_CREATE_PROPERTIES=false`. The database id
is read as the worker reads it: from the end of the last path segment, so a URL with a title works.

## Disconnect

Unset the switches and restart nothing: nothing is queued while `OMC_MEMORY_PUBLISH` is off. Notes, pages and rows already published stay
where they are; remove them in the notebook itself.
