import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { eventWatchStateDir } from './paths.js';

/** Claimed ids kept for deduplication; the oldest are dropped first. */
const MAX_CLAIMED_IDS = 5000;

/** The daemon and the webhook listener share this file; wait for the other writer instead of failing. */
const CLAIM_LOCK_TIMEOUT_MS = 5000;

/**
 * Claims an event id across processes. The polling daemon and the webhook
 * listener both report the same GitHub transition; the first claim wins.
 * Returns false when the id was claimed before.
 */
export function claimEventId(eventId: string, dir: string = eventWatchStateDir()): boolean {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'claimed-events.txt');
  return withFileLockSync(join(dir, 'claimed-events.lock'), () => {
    const claimed = existsSync(file)
      ? readFileSync(file, 'utf8').split('\n').filter((line) => line !== '')
      : [];
    if (claimed.includes(eventId)) return false;
    claimed.push(eventId);
    atomicWriteFileSync(file, `${claimed.slice(-MAX_CLAIMED_IDS).join('\n')}\n`);
    return true;
  }, { timeoutMs: CLAIM_LOCK_TIMEOUT_MS });
}

/** Forgets an id that was claimed but not delivered, so the next observation can send it again. */
export function releaseEventId(eventId: string, dir: string = eventWatchStateDir()): void {
  const file = join(dir, 'claimed-events.txt');
  if (!existsSync(file)) return;
  withFileLockSync(join(dir, 'claimed-events.lock'), () => {
    const claimed = readFileSync(file, 'utf8').split('\n').filter((line) => line !== '' && line !== eventId);
    atomicWriteFileSync(file, claimed.length > 0 ? `${claimed.join('\n')}\n` : '');
  }, { timeoutMs: CLAIM_LOCK_TIMEOUT_MS });
}
