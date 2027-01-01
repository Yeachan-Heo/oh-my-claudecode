// The messages the session hook shows for leftovers. A message is shown once per state: an entry is picked when its state differs
// from the state last shown, and the choice and the marking happen under one lock. This module does not import the sweep or
// the assessment, because the hook loads it on every session start.
import { markNotified, readAbandonedState, type AbandonedItem } from './state.js';

const NOTICE_LIMIT = 5;
// Wait limits for the hook: when the state is busy, the hook shows nothing rather than delay the session start.
const NOTICE_BUDGET = { busyTimeoutMs: 250, processProbeTimeoutMs: 100, overallTimeoutMs: 250 };

/**
 * Picks up to five entries whose state differs from the state last shown, marks them as shown now, and returns their messages.
 * Returns no messages when the lock is busy, the state is absent or it cannot be read.
 */
export function takeAbandonedNotices(now: number, options: { file?: string } = {}): string[] {
  if (readAbandonedState(options.file).items.length === 0) return [];
  let lines: string[] = [];
  const update = markNotified((items) => {
    const picked = items.flatMap((item) => {
      const text = item.state === item.notified_state ? null : noticeText(item);
      return text === null ? [] : [{ key: item.key, text }];
    }).slice(0, NOTICE_LIMIT);
    lines = picked.map((entry) => entry.text);
    return picked.map((entry) => entry.key);
  }, now, { file: options.file, budget: NOTICE_BUDGET });
  return update.acquired ? lines : [];
}

function noticeText(item: AbandonedItem): string | null {
  return item.kind === 'team' ? teamText(item) : processText(item);
}

function teamText(item: AbandonedItem): string | null {
  const team = `[OMC] Team ${item.name} in ${item.cwd}`;
  switch (item.state) {
    case 'busy':
      return `${team} lost its leader but is still working. Nothing was stopped. Take it over from a Claude session in that directory: omc team takeover ${item.name}`;
    case 'unknown':
      return `${team} may have lost its leader, but OMC could not confirm it. Nothing was stopped.`;
    case 'stopped':
      return `${team} lost its leader and was idle, so its workers were stopped. Reports, tasks and worktrees are kept. From a Claude session in that directory run: omc team takeover ${item.name}. Then: omc team wake ${item.name}`;
    case 'refused':
      return `${team} lost its leader, but its workers could not all be stopped (${item.evidence}). See: omc doctor processes`;
    default:
      return null;
  }
}

function processText(item: AbandonedItem): string | null {
  const orphan = `[OMC] An orphaned ${item.name}`;
  switch (item.state) {
    case 'busy':
      return `${orphan} is still working. Nothing was stopped. See: omc doctor processes`;
    case 'stopped':
      return `${orphan} was stopped: the session that started it is gone.`;
    case 'refused':
      return `${orphan} could not be stopped (${item.evidence}). See: omc doctor processes`;
    default:
      return null;
  }
}
