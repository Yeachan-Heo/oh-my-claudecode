// The messages the session hook shows for leftovers. A message is shown once per state: an entry is picked when its state differs
// from the state last shown, and the choice and the marking happen under one lock. This module does not import the sweep or
// the assessment, because the hook loads it on every session start.
import { markNotified, readAbandonedState, type AbandonedItem } from './state.js';

const NOTICE_LIMIT = 5;
// Wait limits for the hook: when the state is busy, the hook shows nothing rather than delay the session start.
const NOTICE_BUDGET = { busyTimeoutMs: 250, processProbeTimeoutMs: 100, overallTimeoutMs: 250 };

/** The team-mail block the session start delivered in full: the teams its full text names, and the state root of the session that showed it. */
export interface ShownMail {
  teams: readonly string[];
  omcRoot: string;
  /** The state root a directory resolves to. A rejection counts as another root. */
  resolveRoot: (directory: string) => Promise<string>;
}

export interface NoticeOptions {
  file?: string;
  shownMail?: ShownMail;
}

/**
 * Picks up to five entries whose state differs from the state last shown, marks them as shown now, and returns their messages.
 * A busy or stopped team named in `shownMail.teams` whose directory resolves to `shownMail.omcRoot` is passed over: its entry is marked
 * as shown without a message, and it takes no place among the five. The team-mail block gives the takeover command for such a team when
 * it is asleep or its leader is known to be gone or an earlier session of this Claude; otherwise it says only that another session leads
 * it. Returns no messages when the lock is busy, the state is absent or it cannot be read.
 */
export async function takeAbandonedNotices(now: number, options: NoticeOptions = {}): Promise<string[]> {
  const stored = readAbandonedState(options.file).items;
  if (stored.length === 0) return [];
  const passedOver = await passedOverKeys(stored, options.shownMail);
  let lines: string[] = [];
  const update = markNotified((items) => {
    const keys: string[] = [];
    const texts: string[] = [];
    for (const item of items) {
      const text = item.state === item.notified_state ? null : noticeText(item);
      if (text === null) continue;
      if (passedOver.has(item.key)) {
        keys.push(item.key);
      } else if (texts.length < NOTICE_LIMIT) {
        texts.push(text);
        keys.push(item.key);
      }
    }
    lines = texts;
    return keys;
  }, now, { file: options.file, budget: NOTICE_BUDGET });
  return update.acquired ? lines : [];
}

async function passedOverKeys(items: readonly AbandonedItem[], shownMail: ShownMail | undefined): Promise<ReadonlySet<string>> {
  const keys = new Set<string>();
  if (shownMail === undefined) return keys;
  for (const item of items) {
    if (item.kind !== 'team' || (item.state !== 'busy' && item.state !== 'stopped') || !shownMail.teams.includes(item.name)) continue;
    if (await resolvesToOmcRoot(item.cwd, shownMail)) keys.add(item.key);
  }
  return keys;
}

async function resolvesToOmcRoot(directory: string, shownMail: ShownMail): Promise<boolean> {
  try {
    return (await shownMail.resolveRoot(directory)) === shownMail.omcRoot;
  } catch {
    return false;
  }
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
