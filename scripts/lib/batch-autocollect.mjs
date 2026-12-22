// SessionStart collect of the batch engine: settles the open tasks of this project once, without waiting, and offers the lines of the
// tasks that settled, together with the notices of earlier SessionStarts that were never confirmed. Off unless OMC_BATCH=1;
// OMC_BATCH_AUTOCOLLECT=0 switches only this collect off.
// The engine runs in-process, so the session-advisory child is the only process that spends the budget.
// A task another command holds is skipped without a line. `budgetMs` (optional) bounds the start of new tasks: none starts once
// the budget has run out after the collect starts, so module loading does not use the budget up.
// Returns { line, confirm } or null. The notices stay on their records until `confirm()` runs; the caller runs it only after the
// line reached the user. A line that never arrived is offered again by the next SessionStart.
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import process from 'node:process';

const require = createRequire(import.meta.url);

export async function batchAutocollectLine({ directory, env = process.env, budgetMs }) {
  if (env.OMC_BATCH !== '1' || env.OMC_BATCH_AUTOCOLLECT === '0') return null;
  const { contextOf } = require('../provider/lib/batch-context.cjs');
  const engine = require('../provider/lib/batch-engine.cjs');
  const root = realpathSync(directory);
  const ctx = contextOf(env, root);
  const deadline = budgetMs === undefined ? undefined : Date.now() + budgetMs;
  const notices = await engine.sessionNotices(ctx, { project: root, deadline });
  const heads = notices.flatMap((notice) => notice.lines).filter((line) => line.startsWith('task '));
  if (heads.length === 0) return null;
  return { line: heads.join('; '), confirm: () => engine.confirmNotices(ctx, notices) };
}
