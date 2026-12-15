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

Use `src/features/decision-trail/index.ts`. The module exports
`defaultDecisionTrailPath(taskSlug, worktreeRoot?, env?)`,
`appendDecisionTrail(trailPath, entry)`, and `readDecisionTrail(trailPath)`.
Both file operations are async. Await each operation and report failures.

Run this source invocation from the OMC source checkout with its installed
`tsx` dependency. Replace the project directory, task slug, run ID, and note.
Use an absolute project directory. For this checkout, omit that argument.

```bash
node --import tsx --input-type=module <<'JS'
	import { appendDecisionTrail, defaultDecisionTrailPath } from './src/features/decision-trail/index.ts';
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

This is a source-module entry point, not an installed `omc` subcommand.
The writer adds a UTC ISO `ts` when you omit it. You can supply a UTC ISO
timestamp for recorded events.

The canonical path is `<OMC root>/<project scope>/state/decision-trail-{task-slug}.tsv`.
The root follows native `OMC_STATE_DIR` and parent `.omc-workspace` resolution.
The project scope separates sibling repositories under a shared root.
When a pre-scope trail already exists at
`<OMC root>/state/decision-trail-{task-slug}.tsv` and the scoped file does not,
`defaultDecisionTrailPath` reopens the legacy trail instead of starting a second file.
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
