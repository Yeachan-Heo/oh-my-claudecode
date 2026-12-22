import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { acquireFileLock, releaseFileLock, type FileLockHandle } from '../lib/file-lock.js';
import { CoordinatorError } from './envelope.js';
import { lastSeq, readEvents, type CoordinatorEvent } from './events.js';
import { coordinatorStateDir } from './paths.js';

/**
 * Optional webhook of new events: OMC_COORDINATOR_MCP_WEBHOOK_URL. Each new event row is POSTed as JSON with a 3 s limit
 * and no retries. An address is accepted only over https, or over http to the loopback address.
 *
 * Several server processes may run the webhook on one state directory, so the position of each (address, key) is kept in
 * the file webhook-cursors.json there. A row is posted only while its process holds the cursor lock, and the position is
 * written right after the post. A process that dies between the post and the write leaves the position behind, so the
 * next process posts that row again: delivery is at least once, and the body carries event_id so a receiver can skip a repeat.
 */

const POST_TIMEOUT_MS = 3_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const CURSOR_BATCH = 500;
// A process waits this long for the cursor lock, which another process holds only for one post (at most POST_TIMEOUT_MS).
const CURSOR_LOCK_WAIT_MS = 5_000;
// A lock whose holder died is reaped after this long. It is longer than one post, so a live holder keeps its lock.
const CURSOR_LOCK_STALE_MS = 10_000;
// The urls with a delivery run in progress in this process: a run that starts while one is still posting returns at once.
const running = new Set<string>();

type Cursors = Record<string, number | undefined>;

/** The webhook address from the environment, or undefined when none is set. Throws webhook_url_refused for an unsafe one. */
export function webhookTargetOf(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.OMC_COORDINATOR_MCP_WEBHOOK_URL?.trim();
  if (!raw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CoordinatorError('webhook_url_refused', 'OMC_COORDINATOR_MCP_WEBHOOK_URL is not a URL');
  }
  if (parsed.protocol === 'https:') return raw;
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) return raw;
  throw new CoordinatorError('webhook_url_refused', 'the webhook needs https, or http to the loopback address');
}

async function post(url: string, body: CoordinatorEvent): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      // A redirect would send the event body to another address, which the https or loopback check never saw.
      redirect: 'error',
    });
  } catch {
    // no retries: a failed post is not delivered again, and never stops the coordinator
  } finally {
    clearTimeout(timer);
  }
}

function cursorsPath(): string {
  return join(coordinatorStateDir(), 'webhook-cursors.json');
}

function cursorLockPath(): string {
  return join(coordinatorStateDir(), 'webhook-cursors.json.lock');
}

/**
 * The position key of a key under one address. The address is hashed, so a token in its query is not written to the state
 * directory.
 */
function cursorId(url: string, key: string): string {
  return `${createHash('sha256').update(url).digest('hex').slice(0, 16)}/${key}`;
}

function readCursors(): Cursors {
  const path = cursorsPath();
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new CoordinatorError('webhook_state_unreadable', 'the webhook cursor file is not valid JSON');
  }
  const cursors = (parsed as { cursors?: unknown } | null)?.cursors;
  if (!cursors || typeof cursors !== 'object' || Array.isArray(cursors)) {
    throw new CoordinatorError('webhook_state_unreadable', 'the webhook cursor file has no cursors object');
  }
  return cursors as Cursors;
}

function writeCursors(cursors: Cursors): void {
  mkdirSync(coordinatorStateDir(), { recursive: true });
  atomicWriteFileSync(cursorsPath(), JSON.stringify({ version: 1, cursors }, null, 2) + '\n');
}

async function acquireCursorLock(): Promise<FileLockHandle | null> {
  mkdirSync(coordinatorStateDir(), { recursive: true });
  return acquireFileLock(cursorLockPath(), { timeoutMs: CURSOR_LOCK_WAIT_MS, retryDelayMs: 25, staleLockMs: CURSOR_LOCK_STALE_MS });
}

/**
 * Sets the position of each key that has none yet to its current end, so a first start does not post the rows already in
 * the logs. A key that has a position keeps it, so rows written while no server ran are posted by the next one. A key first
 * seen later starts at 0: all of its rows are new. Throws when the cursor lock stays held by another process.
 */
export async function seedWebhookCursors(url: string, keys: string[]): Promise<void> {
  const handle = await acquireCursorLock();
  if (!handle) throw new CoordinatorError('webhook_busy', 'the webhook cursors are held by another coordinator process; try again');
  try {
    const cursors = readCursors();
    for (const key of keys) {
      const id = cursorId(url, key);
      if (cursors[id] === undefined) cursors[id] = lastSeq(key);
    }
    writeCursors(cursors);
  } finally {
    releaseFileLock(handle);
  }
}

/**
 * Posts one row if the shared position of its key is still before it. The position is read and advanced under the cursor
 * lock, so two processes never post the same row. 'busy' means the lock was not free in time: the run stops and the next
 * poll continues from the position.
 */
async function postRowOnce(url: string, key: string, row: CoordinatorEvent): Promise<'posted' | 'delivered' | 'busy'> {
  const handle = await acquireCursorLock();
  if (!handle) return 'busy';
  try {
    const cursors = readCursors();
    const id = cursorId(url, key);
    if ((cursors[id] ?? 0) >= row.seq) return 'delivered';
    await post(url, row);
    cursors[id] = row.seq;
    writeCursors(cursors);
    return 'posted';
  } finally {
    releaseFileLock(handle);
  }
}

/**
 * Posts the rows of each key that are newer than the shared position for this url. Returns the number of rows posted by
 * this run. A run that overlaps a run still posting in this process returns 0 at once.
 */
export async function deliverWebhookEvents(url: string, keys: string[]): Promise<number> {
  if (running.has(url)) return 0;
  running.add(url);
  let posted = 0;
  try {
    for (const key of keys) {
      const from = readCursors()[cursorId(url, key)] ?? 0;
      for (const row of readEvents(key, from, CURSOR_BATCH)) {
        const outcome = await postRowOnce(url, key, row);
        if (outcome === 'busy') return posted;
        if (outcome === 'posted') posted += 1;
      }
    }
  } finally {
    running.delete(url);
  }
  return posted;
}
