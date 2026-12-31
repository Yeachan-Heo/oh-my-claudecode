/**
 * OMC HUD - Check Queue Element
 *
 * Shows where the session's waiting check ticket stands in the queue of `omc queue`: `queue 2/3` is the second of three waiting runs.
 */

import { existsSync } from 'node:fs';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { DEFAULT_HUD_LABELS, type CheckQueueWait, type HudLabels } from '../types.js';

const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

/**
 * The place of the session's first waiting check ticket among the waiting runs, or null when it has none.
 * Without a queue folder nothing is read, so a status line with no queue in use does no work.
 * A busy or unreadable queue gives null too; listCheckTickets also removes the dead tickets it finds, as `omc queue` does.
 */
export async function readCheckQueueWait(sessionId: string): Promise<CheckQueueWait | null> {
  if (!existsSync(getGlobalOmcStatePath('check-queue'))) return null;
  try {
    const { listCheckTickets } = await import('../../../scripts/lib/check-queue.mjs');
    const { waiting } = listCheckTickets();
    const index = waiting.findIndex((ticket) => ticket.session_id === sessionId);
    return index === -1 ? null : { position: index + 1, waiting: waiting.length };
  } catch {
    return null;
  }
}

/**
 * Render the queue place, e.g. `queue 2/3`. Returns null when the session has no waiting ticket.
 */
export function renderCheckQueue(
  wait: CheckQueueWait | null,
  labels: Pick<HudLabels, 'checkQueue'> = DEFAULT_HUD_LABELS,
): string | null {
  if (!wait) return null;
  return `${YELLOW}${labels.checkQueue} ${wait.position}/${wait.waiting}${RESET}`;
}
