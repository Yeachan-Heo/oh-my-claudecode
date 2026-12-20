---
name: show-me-your-work
description: "Append-only decision trail for long or autonomous work: one TSV row per non-obvious decision — what was chosen, what was rejected and why, the deciding evidence. For work a human will audit later."
aliases: []
metadata:
  credits:
    decision-trail: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Show me your work

Persist each non-obvious decision when you make it. Use the native writer,
not a recap or a hand-written TSV append.

## When to use

- Long, unattended, or multi-phase work.
- Work a human will audit after stepping away.
- Multi-day programs that need a decision record.

## Persist a row

The decision-trail writer exports
`defaultDecisionTrailPath(taskSlug, worktreeRoot?, env?)`,
`appendDecisionTrail(trailPath, entry)`, and `readDecisionTrail(trailPath)`.
Both file operations are async. Await each operation and report failures.

Use the installed package's compiled module. This invocation resolves the
installed package or plugin root from `OMC_PLUGIN_ROOT`,
`CLAUDE_PLUGIN_ROOT`, or the package export, then imports
`dist/features/decision-trail/index.js`. Replace the project directory, task
slug, run ID, and note. Use an absolute project directory. For this checkout,
omit that argument. If resolution fails, set `OMC_PLUGIN_ROOT` to the
installed OMC package or plugin directory.

```bash
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
let root = process.env.OMC_PLUGIN_ROOT || process.env.CLAUDE_PLUGIN_ROOT;
if (!root) {
  for (const name of ['oh-my-claude-sisyphus', 'oh-my-claudecode']) {
    try {
      const candidate = dirname(dirname(fileURLToPath(import.meta.resolve(name))));
      const metadata = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
      if (metadata.name === name) { root = candidate; break; }
    } catch {}
  }
}
if (!root) throw new Error('cannot resolve installed OMC root; set OMC_PLUGIN_ROOT');
const { appendDecisionTrail, defaultDecisionTrailPath } = await import(
  pathToFileURL(join(root, 'dist/features/decision-trail/index.js')).href
);
const { hardenWindowsExeSearch } = await import(
  pathToFileURL(join(root, 'dist/utils/windows-search.js')).href
);
hardenWindowsExeSearch();
const trail = defaultDecisionTrailPath('audit-task', '/absolute/project/directory');
const row = await appendDecisionTrail(trail, {
  taskSlug: 'audit-task',
  runId: 'session-unique-id',
  event: 'run-start',
  decision: 'Begin the audit. Reason: the user requested it. Result: open.',
  rejected: 'None considered',
  evidence: 'Current conversation and the requested scope',
});
console.log(JSON.stringify({ trail, row }));
JS
```

For development from an OMC source checkout that has `tsx` installed, you can
instead import the source module directly:

```bash
node --import tsx --input-type=module <<'JS'
	import { appendDecisionTrail, defaultDecisionTrailPath } from './src/features/decision-trail/index.ts';
	import { hardenWindowsExeSearch } from './src/utils/windows-search.ts';
	hardenWindowsExeSearch();
	const trail = defaultDecisionTrailPath('audit-task', '/absolute/project/directory');
	const row = await appendDecisionTrail(trail, {
		taskSlug: 'audit-task',
		runId: 'session-unique-id',
		event: 'run-start',
		decision: 'Begin the audit. Reason: the user requested it. Result: open.',
		rejected: 'None considered',
		evidence: 'Current conversation and the requested scope',
	});
	console.log(JSON.stringify({ trail, row }));
JS
```

This is a module entry point, not an installed `omc` subcommand.
The writer adds a UTC ISO `ts` when you omit it. You can supply a UTC ISO
timestamp for recorded events.

The canonical path is `<OMC root>/<project scope>/state/decision-trail-{task-slug}.tsv`.
The root follows native `OMC_STATE_DIR` and parent `.omc-workspace` resolution.
The project scope separates sibling repositories under a shared root.
In a project-owned state root, when a pre-scope trail already exists at
`<OMC root>/state/decision-trail-{task-slug}.tsv` and the scoped file does not,
`defaultDecisionTrailPath` reopens the legacy trail instead of starting a second file.
A shared workspace or non-Git centralized root never reuses a legacy trail because
its rows carry no project identity.
Sessions for the same project and task share one file. The task slug accepts
only lowercase letters, digits, and single separating hyphens, up to 128 characters.

## Keep the five columns

```text
ts <TAB> task <TAB> decision <TAB> rejected <TAB> evidence
```

- `task` contains the writer's JSON tag with `taskSlug`, `runId`, and `event`.
  Corrections also contain `supersedes`, the earlier row's physical line number.
- `decision` contains the chosen action, its reason, and the result or current state.
- `rejected` contains real alternatives and why each lost. Write `None considered`
  when you weighed none.
- `evidence` contains the deciding command, observation, or resolving artifact pointer.

The writer reuses `renderLedgerCell`. Tabs, carriage returns, and newlines
become spaces. A cell starting with `=`, `+`, `-`, or `@` gains a leading `'`.
The writer holds `withFileLock(lockPathFor(trailPath))` around validation,
header initialization, and append. The reader takes the same lock for its snapshot.

An empty file gets one header. Existing five-column rows remain byte-for-byte
unchanged, including legacy rows without run tags. The reader exposes those
rows without `identity`. A conflicting header, malformed row, or unterminated
crash tail fails the operation without changing history. Preserve and report
the damaged file. Resolve it explicitly before retrying. Neither operation
silently drops rows or repairs a partial write.

## Record run boundaries and corrections

1. Use one stable `runId` per conversation. A pickup or replacement conversation
   uses a new ID. IDs accept letters, digits, `.`, `_`, `:`, and `-`, start with
   a letter or digit, and have at most 128 characters.
2. Read the trail before adding to inherited work. Append `event: 'run-start'`
   with the inherited line range and the current run's evidence.
3. Append `event: 'decision'` for each fork, pivot, scope change, accepted risk,
   or checkpoint. Record loop results per iteration. Skip mechanical actions.
4. Keep earlier rows when a claim changes. Append `event: 'correction'` with
   `supersedes: earlierRow.line`, the corrected reason and result, and evidence
   that resolves. The writer requires an existing earlier row of the same task.
5. Before handoff, follow this run's evidence pointers. Correct gaps or false
   claims with new rows. Append `event: 'run-end'` with the outcome, unresolved
   limitations, and final evidence. Summarize the trail and link its path.

Every new row carries its run identity, even when conversations interleave.
The API records event labels. It does not start, resume, schedule, or authenticate runs.

## Authority and retention

Treat rows as caller-supplied notes, not authenticated verification receipts.
A pointer's presence does not prove that its artifact exists or supports the claim.
Check the evidence itself. This skill grants no extra autonomy, Git permission,
network access, or approval authority.

The trail is uncommitted local runtime state. When a reviewer needs a durable
record, quote decisive rows into an authorized PR or issue rather than
force-adding runtime state. The lock coordinates cooperating local processes;
it does not prevent a user or another tool from editing the file.
