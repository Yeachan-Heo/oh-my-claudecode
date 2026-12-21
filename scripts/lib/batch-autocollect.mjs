// SessionStart collect of the batch engine: collects the open tasks of this project once, without waiting, and returns one
// line for the tasks that settled. Off unless OMC_BATCH=1; OMC_BATCH_AUTOCOLLECT=0 switches only this collect off.
// The engine runs in-process, so the session-advisory child is the only process that spends the budget.
// A task another command holds is skipped without a line. `budgetMs` (optional) bounds the start of new tasks: none starts once
// the budget has run out after the collect starts, so module loading does not use the budget up.
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import process from 'node:process';

const require = createRequire(import.meta.url);

export async function batchAutocollectLine({ directory, env = process.env, budgetMs }) {
  if (env.OMC_BATCH !== '1' || env.OMC_BATCH_AUTOCOLLECT === '0') return null;
  const { contextOf } = require('../provider/lib/batch-context.cjs');
  const engine = require('../provider/lib/batch-engine.cjs');
  const root = realpathSync(directory);
  const deadline = budgetMs === undefined ? undefined : Date.now() + budgetMs;
  const lines = await engine.collectReady(contextOf(env, root), { project: root, deadline, quietBusy: true });
  const heads = lines.filter((line) => line.startsWith('task '));
  return heads.length === 0 ? null : heads.join('; ');
}
