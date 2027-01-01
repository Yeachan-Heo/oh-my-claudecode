/**
 * The team API on a remote worker host. The leader keeps the team state, so the host does not act on it: each operation becomes an
 * entry in the outbox of the worker home, and the answer is the reply the leader writes to replies/<id>.json. Nothing here reads
 * or writes the local team state.
 */
import { randomUUID } from 'crypto';
import { existsSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import { withFileLock } from '../lib/file-lock.js';
import { stableStringify } from '../lib/stable-hash.js';
import { readJsonObjectOrNull, sha256Of, writeJsonAtomic } from './remote-files.js';
import type { TeamApiEnvelope, TeamApiOperation } from './api-interop.js';

/** The largest request the host takes: 256 KiB of UTF-8 JSON. */
const REQUEST_MAX_BYTES = 256 * 1024;
/** How long a call waits for the leader's reply when the caller does not give another time. */
const DEFAULT_WAIT_MS = 90_000;
const POLL_MS = 50;
const LOCK_TIMEOUT_MS = 30_000;
/** Outbox entries are numbered with 12 digits, so that their names sort in the order they were made. */
const SEQ_DIGITS = 12;
const SEQ_MAX = 10 ** SEQ_DIGITS - 1;
const ENTRY_NAME = /^(\d{12})-(.+)\.json$/;
const LEADER_UNREACHABLE_MESSAGE = 'The leader has not answered yet. Run the same command again to get its answer.';

/** Messages: each call makes its own entry. Without a reply the call succeeds with queued:true, and the entry stays for the leader. */
const MESSAGE_OPERATIONS: ReadonlySet<TeamApiOperation> = new Set<TeamApiOperation>(['send-message', 'broadcast']);
/** Reads: each call makes its own entry. Without a reply the call removes its entry and fails with leader_unreachable. */
const READ_OPERATIONS: ReadonlySet<TeamApiOperation> = new Set<TeamApiOperation>([
  'mailbox-list',
  'list-tasks',
  'read-task',
  'read-config',
  'read-manifest',
  'read-worker-status',
  'read-worker-heartbeat',
  'read-shutdown-ack',
  'read-monitor-snapshot',
  'read-task-approval',
  'read-recovery-result',
  'get-summary',
]);

/** An outbox entry of one call: its file name, and the id that names its reply. */
interface OutboxEntry {
  name: string;
  id: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function leaderUnreachable(operation: TeamApiOperation): TeamApiEnvelope {
  return { ok: false, operation, error: { code: 'leader_unreachable', message: LEADER_UNREACHABLE_MESSAGE } };
}

/** The outbox entry of an unanswered mutation with the same digest, or null. */
function findEntry(outbox: string, operation: TeamApiOperation, digest: string): OutboxEntry | null {
  for (const name of readdirSync(outbox).sort()) {
    const match = ENTRY_NAME.exec(name);
    if (match === null) continue;
    const entry = readJsonObjectOrNull(join(outbox, name), 'outbox_entry_invalid');
    if (entry?.op === operation && entry.digest === digest) return { name, id: match[2] };
  }
  return null;
}

/** Takes the next number of the outbox. The counter is kept apart from the entries, so a removed entry never frees its number. */
function nextSeq(home: string): number {
  const path = join(home, 'outbox-seq');
  const stored = readJsonObjectOrNull(path, 'outbox_seq_invalid');
  const previous: unknown = stored?.seq ?? 0;
  if (typeof previous !== 'number' || !Number.isSafeInteger(previous) || previous < 0) {
    throw new Error('outbox-seq does not hold a sequence number');
  }
  if (previous >= SEQ_MAX) throw new Error('the outbox has used all its sequence numbers');
  const seq = previous + 1;
  writeJsonAtomic(path, { seq });
  return seq;
}

/** Writes the entry of a call, or joins the unanswered entry of the same mutation. Runs under the outbox lock. */
function enqueue(home: string, operation: TeamApiOperation, args: Record<string, unknown>, digest: string): OutboxEntry {
  const outbox = join(home, 'outbox');
  if (!MESSAGE_OPERATIONS.has(operation) && !READ_OPERATIONS.has(operation)) {
    const existing = findEntry(outbox, operation, digest);
    if (existing !== null) return existing;
  }
  const seq = nextSeq(home);
  const id = randomUUID();
  const name = `${String(seq).padStart(SEQ_DIGITS, '0')}-${id}.json`;
  writeJsonAtomic(join(outbox, name), { seq, id, op: operation, input: args, digest });
  return { name, id };
}

/**
 * Takes the leader's reply of an entry and removes the entry with it, or returns null while there is no reply. With `release`, an
 * entry without a reply is removed too and the answer is leader_unreachable. Runs under the outbox lock.
 */
function receive(home: string, entry: OutboxEntry, operation: TeamApiOperation, release: boolean): Promise<TeamApiEnvelope | null> {
  return withFileLock(join(home, 'outbox.lock'), () => {
    const replyPath = join(home, 'replies', `${entry.id}.json`);
    const entryPath = join(home, 'outbox', entry.name);
    const reply = readJsonObjectOrNull(replyPath, 'reply_invalid');
    if (reply !== null) {
      if (typeof reply.ok !== 'boolean') throw new Error(`replies/${entry.id}.json is not an answer of the team API`);
      rmSync(entryPath, { force: true });
      rmSync(replyPath, { force: true });
      return reply as TeamApiEnvelope;
    }
    if (release || !existsSync(entryPath)) {
      rmSync(entryPath, { force: true });
      return leaderUnreachable(operation);
    }
    return null;
  }, { timeoutMs: LOCK_TIMEOUT_MS });
}

async function waitForReply(home: string, entry: OutboxEntry, operation: TeamApiOperation, waitMs: number): Promise<TeamApiEnvelope> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const answer = await receive(home, entry, operation, false);
    if (answer !== null) return answer;
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(POLL_MS, left));
  }
  // The last look is made after the deadline, so a reply that came in meanwhile is not lost.
  const answer = await receive(home, entry, operation, READ_OPERATIONS.has(operation));
  if (answer !== null) return answer;
  return MESSAGE_OPERATIONS.has(operation)
    ? { ok: true, operation, data: { queued: true } }
    : leaderUnreachable(operation);
}

/**
 * Runs a team API operation through the remote worker home: writes it to the outbox and waits up to `waitMs` for the leader's reply.
 * A request larger than 256 KiB is refused before anything is written.
 */
export async function executeRemoteTeamApi(
  home: string,
  operation: TeamApiOperation,
  args: Record<string, unknown>,
  { waitMs = DEFAULT_WAIT_MS }: { waitMs?: number } = {},
): Promise<TeamApiEnvelope> {
  if (Buffer.byteLength(JSON.stringify(args), 'utf8') > REQUEST_MAX_BYTES) {
    return { ok: false, operation, error: { code: 'request_too_large', message: 'the request is larger than 256 KiB' } };
  }
  if (!existsSync(join(home, 'outbox'))) {
    return { ok: false, operation, error: { code: 'worker_not_prepared', message: 'the remote worker home has no outbox; prepare the worker first' } };
  }
  const digest = sha256Of(stableStringify({ op: operation, input: args }));
  const entry = await withFileLock(
    join(home, 'outbox.lock'),
    () => enqueue(home, operation, args, digest),
    { timeoutMs: LOCK_TIMEOUT_MS },
  );
  return waitForReply(home, entry, operation, waitMs);
}
