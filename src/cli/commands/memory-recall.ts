/**
 * `omc memory recall-log`: the last rows of the recall shadow log, what OMC_MEMORY_RECALL=on would have injected.
 */

import { readShadowTail, shadowPath } from '../../hooks/memory-recall/log.js';
import { recallMode } from '../../hooks/memory-recall/gate.js';

const DEFAULT_TAIL = 20;

export function memoryRecallLogCommand(root: string, options: { tail?: string | boolean }): number {
  const parsed = typeof options.tail === 'string' ? Number(options.tail) : DEFAULT_TAIL;
  const count = Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_TAIL;
  if (recallMode() === 'off') {
    console.log('OMC_MEMORY_RECALL is off; shadow rows are written only with OMC_MEMORY_RECALL=shadow.');
  }
  const rows = readShadowTail(root, count);
  if (rows.length === 0) {
    console.log(`No shadow rows in ${shadowPath(root)}.`);
    return 0;
  }
  for (const row of rows) console.log(JSON.stringify(row));
  return 0;
}
