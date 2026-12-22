/**
 * Remote event spool of the tool-call capture (OMC_MEMORY_REMOTE_INGEST=1, with OMC_MEMORY_REMOTE_URL and the name of the
 * environment variable that holds the key in OMC_MEMORY_REMOTE_KEY_ENV). Each captured tool call is written as one envelope
 * line, after the private blocks are removed and the secrets are masked. The line first goes to a file of its own in the
 * inbox, which needs no lock. The holder of the spool lock then merges the inbox into spool.jsonl and sends the spool, oldest
 * first, in batches, to POST /api/hooks/ingest. Only the lock holder sends, so parallel hooks neither lose nor repeat an
 * envelope; an envelope that finds the lock taken waits in the inbox for the next call. Nothing is sent or written for an
 * off-record session. A failed send keeps the spool for the next call; the capture never fails.
 *
 * Source of the request shape and the answers (202 removes the batch, 413 splits it, 400 and 422 split it down to
 * single envelopes, 429 waits Retry-After): claude-mem (Apache-2.0), cowork/PRO-ENDPOINT-SPEC.md, section 1.
 */

import { randomBytes } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { endpointAllowed } from '../../hooks/memory-recall/judge.js';
import { offRecordMarkedSync, offRecordSwitchOn } from '../../../scripts/lib/off-record-gate.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { atomicWriteFileSync } from '../atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../file-lock.js';
import { getOmcRoot, getWorktreeRoot } from '../worktree-paths.js';

/** Each payload field, in bytes, after the masking. */
export const FIELD_BYTES = 16 * 1024;
/** One envelope, in bytes. A larger envelope is dropped with a row. The request body limit of the service is 256 KB. */
export const ENVELOPE_BYTES = 256 * 1024;
const BATCH_ENVELOPES = 20;
const REQUEST_TIMEOUT_MS = 2000;
/** The whole capture (lock wait and send included), so that the hook stays within its time limit of 3 s. */
const CAPTURE_BUDGET_MS = 2000;
/** A new batch starts only when the budget left holds it: at least this much, and at least as long as the last batch took. */
const MIN_NEXT_BATCH_MS = 500;
/** A lock left by a hook that was killed is reaped after this age, once its holder is gone. */
const LOCK_STALE_MS = 5000;
/** The spool holds at most this many envelopes; the oldest go first, with a row in dropped.jsonl. */
const MAX_SPOOL_ENVELOPES = 500;
const RETRY_AFTER_DEFAULT_S = 60;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface RemoteIngestConfig {
  /** Origin of the service (scheme, host, port). */
  origin: string;
  /** The key, read from the environment variable that OMC_MEMORY_REMOTE_KEY_ENV names. Never logged. */
  key: string;
}

/** The remote spool configuration, or null when it is off, invalid, or has no key. */
export function loadRemoteIngestConfig(env: NodeJS.ProcessEnv = process.env): RemoteIngestConfig | null {
  if (String(env.OMC_MEMORY_REMOTE_INGEST ?? '').trim() !== '1') return null;
  const raw = String(env.OMC_MEMORY_REMOTE_URL ?? '').trim();
  const keyEnv = String(env.OMC_MEMORY_REMOTE_KEY_ENV ?? '').trim();
  if (!ENV_NAME.test(keyEnv) || !endpointAllowed(raw)) return null;
  const url = new URL(raw);
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') return null;
  if (url.username !== '' || url.password !== '') return null;
  const key = String(env[keyEnv] ?? '').trim();
  return key === '' ? null : { origin: url.origin, key };
}

/** One envelope of the spool: the platform, the event, the project, the session and the sanitized payload. */
export interface RemoteEnvelope {
  v: 1;
  platform: 'claude';
  event: 'observation';
  project: string;
  session_id: string;
  ts: number;
  payload: {
    session_id: string;
    cwd: string;
    tool_name: string;
    tool_use_id: string | null;
    tool_input: string;
    tool_response: string;
  };
}

function capBytes(text: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

// Private blocks go first, then the masking reads what is left: a secret inside a private block never reaches the spool.
function fieldText(value: unknown): string {
  const text = value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return capBytes(maskSecrets(stripPrivate(text)), FIELD_BYTES);
}

/** The envelope of one hook payload, or null for a payload without a tool name or a session. */
export function remoteEnvelopeOf(payload: unknown, root: string, now: number): RemoteEnvelope | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const fields = payload as Record<string, unknown>;
  const toolName = typeof fields.tool_name === 'string' ? fields.tool_name : '';
  const sessionId = typeof fields.session_id === 'string' ? fields.session_id : '';
  if (toolName === '' || sessionId === '') return null;
  return {
    v: 1,
    platform: 'claude',
    event: 'observation',
    project: basename(root).replace(/[^A-Za-z0-9._-]/g, '-') || 'project',
    session_id: sessionId,
    ts: Math.floor(now / 1000),
    payload: {
      session_id: sessionId,
      cwd: root,
      tool_name: toolName,
      tool_use_id: typeof fields.tool_use_id === 'string' ? fields.tool_use_id : null,
      tool_input: fieldText(fields.tool_input),
      tool_response: fieldText(fields.tool_response),
    },
  };
}

/** The spool file of a project: <state>/state/memory-remote/spool.jsonl. */
export function remoteSpoolPath(root: string): string {
  return join(getOmcRoot(root), 'state', 'memory-remote', 'spool.jsonl');
}

function remoteDirOf(root: string): string {
  return dirname(remoteSpoolPath(root));
}

function inboxDirOf(root: string): string {
  return join(remoteDirOf(root), 'inbox');
}

function readSpool(root: string): string[] {
  const path = remoteSpoolPath(root);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf-8').split('\n').filter(line => line.trim() !== '');
}

function writeSpool(root: string, lines: string[]): void {
  mkdirSync(remoteDirOf(root), { recursive: true });
  atomicWriteFileSync(remoteSpoolPath(root), lines.length > 0 ? `${lines.join('\n')}\n` : '');
}

function appendRow(root: string, row: Record<string, unknown>): void {
  mkdirSync(remoteDirOf(root), { recursive: true });
  writeFileSync(join(remoteDirOf(root), 'dropped.jsonl'), `${JSON.stringify(row)}\n`, { flag: 'a' });
}

/** One envelope into the inbox, in a file of its own: written without the lock, merged into the spool by the lock holder. */
function queueEnvelope(root: string, line: string): void {
  const dir = inboxDirOf(root);
  mkdirSync(dir, { recursive: true });
  const name = `${String(Date.now()).padStart(15, '0')}-${process.pid}-${randomBytes(6).toString('hex')}`;
  // Written under a temporary name and renamed, so the holder never reads a half-written envelope.
  const temporary = join(dir, `${name}.tmp`);
  writeFileSync(temporary, `${line}\n`);
  renameSync(temporary, join(dir, `${name}.jsonl`));
}

/** Moves the inbox into the spool, oldest first. Caller holds the spool lock. */
function mergeInbox(root: string): void {
  const dir = inboxDirOf(root);
  if (!existsSync(dir)) return;
  const files = readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort();
  if (files.length === 0) return;
  const lines = readSpool(root);
  for (const file of files) {
    lines.push(...readFileSync(join(dir, file), 'utf-8').split('\n').filter(line => line.trim() !== ''));
  }
  if (lines.length > MAX_SPOOL_ENVELOPES) {
    appendRow(root, { ts: new Date().toISOString(), event: 'remote_dropped', reason: 'spool_full', count: lines.length - MAX_SPOOL_ENVELOPES });
    lines.splice(0, lines.length - MAX_SPOOL_ENVELOPES);
  }
  writeSpool(root, lines);
  for (const file of files) rmSync(join(dir, file), { force: true });
}

interface RemoteState {
  /** Epoch ms before which nothing is sent (a 429 answer). */
  retryAfter: number;
}

function readRemoteState(root: string): RemoteState {
  const path = join(remoteDirOf(root), 'state.json');
  if (!existsSync(path)) return { retryAfter: 0 };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RemoteState>;
    return { retryAfter: typeof parsed.retryAfter === 'number' ? parsed.retryAfter : 0 };
  } catch {
    return { retryAfter: 0 };
  }
}

function writeRemoteState(root: string, state: RemoteState): void {
  mkdirSync(remoteDirOf(root), { recursive: true });
  atomicWriteFileSync(join(remoteDirOf(root), 'state.json'), JSON.stringify(state));
}

type Answer = { status: 202 | 400 | 413 | 422 } | { status: 429; retryAfterS: number } | { status: 'failed' };

// One request, bounded by the request timeout and by what is left of the capture budget.
async function post(config: RemoteIngestConfig, lines: string[], fetchImpl: typeof fetch, deadline: number): Promise<Answer> {
  const timeoutMs = Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now());
  if (timeoutMs <= 0) return { status: 'failed' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${config.origin}/api/hooks/ingest`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${config.key}`,
        'x-cmem-platform': 'claude',
      },
      body: `{"v":1,"batch":[${lines.join(',')}]}`,
      redirect: 'error',
      signal: controller.signal,
    });
    await response.text().catch(() => '');
    const status = response.status;
    if (status === 202 || status === 400 || status === 413 || status === 422) return { status };
    if (status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      return { status: 429, retryAfterS: Number.isFinite(seconds) && seconds > 0 ? seconds : RETRY_AFTER_DEFAULT_S };
    }
    return { status: 'failed' };
  } catch {
    return { status: 'failed' };
  } finally {
    clearTimeout(timer);
  }
}

interface SendResult {
  /** The leading envelopes that are done (accepted, or dropped because the service refuses them): they leave the spool. */
  done: number;
  /** Set when sending must stop: a failure, or a wait the service asked for. */
  stop: { retryAfterS?: number } | null;
}

// How the service answered one envelope of a batch: accepted, refused as malformed (400 or 422), or refused as too large (413).
type Verdict = { outcome: 'accepted' } | { outcome: 'rejected'; status: 400 | 422 } | { outcome: 'too_large' };

interface Probe {
  /** The leading envelopes that were resolved, in order. */
  verdicts: Verdict[];
  /** Set when sending must stop: a failure, or a wait the service asked for. */
  stop: { retryAfterS?: number } | null;
}

// A batch the service refuses as too large, or with 400 or 422, is split in halves, down to one envelope. The resolved part
// is always a prefix, because the left half is resolved before the right one is sent.
async function probe(config: RemoteIngestConfig, lines: string[], fetchImpl: typeof fetch, deadline: number): Promise<Probe> {
  const answer = await post(config, lines, fetchImpl, deadline);
  if (answer.status === 202) return { verdicts: lines.map((): Verdict => ({ outcome: 'accepted' })), stop: null };
  if (answer.status === 429) return { verdicts: [], stop: { retryAfterS: answer.retryAfterS } };
  if (answer.status === 'failed') return { verdicts: [], stop: {} };
  if (lines.length === 1) {
    const verdict: Verdict = answer.status === 413 ? { outcome: 'too_large' } : { outcome: 'rejected', status: answer.status === 400 ? 400 : 422 };
    return { verdicts: [verdict], stop: null };
  }
  const middle = Math.ceil(lines.length / 2);
  const left = await probe(config, lines.slice(0, middle), fetchImpl, deadline);
  if (left.stop) return left;
  const right = await probe(config, lines.slice(middle), fetchImpl, deadline);
  return { verdicts: [...left.verdicts, ...right.verdicts], stop: right.stop };
}

// The envelopes of a batch leave the spool when the service accepted one of them; a refused envelope is dropped with a row
// only then, so the refusal is about that envelope and not about the service. A batch refused with 400 or 422 and no accepted
// envelope stays whole: nothing in it is known to be bad, and the service may refuse every envelope (an incompatible version).
async function sendBatch(root: string, config: RemoteIngestConfig, lines: string[], fetchImpl: typeof fetch, deadline: number): Promise<SendResult> {
  const { verdicts, stop } = await probe(config, lines, fetchImpl, deadline);
  const accepted = verdicts.some(verdict => verdict.outcome === 'accepted');
  if (!accepted && verdicts.some(verdict => verdict.outcome === 'rejected')) return { done: 0, stop: stop ?? {} };
  for (const verdict of verdicts) {
    if (verdict.outcome === 'accepted') continue;
    appendRow(root, {
      ts: new Date().toISOString(),
      event: 'remote_dropped',
      reason: verdict.outcome === 'too_large' ? 'too_large' : 'rejected',
      http_status: verdict.outcome === 'too_large' ? 413 : verdict.status,
    });
  }
  return { done: verdicts.length, stop };
}

/**
 * Sends the spool, oldest first, in batches, while the budget left holds the next batch (MIN_NEXT_BATCH_MS). An accepted batch leaves the spool. A wait from a 429
 * answer is kept in the state file: nothing is sent before it ends. Caller holds the spool lock.
 */
export async function flushRemoteSpool(root: string, config: RemoteIngestConfig, now: number, fetchImpl: typeof fetch, deadline: number): Promise<void> {
  mergeInbox(root);
  if (readRemoteState(root).retryAfter > now) return;
  let lastBatchMs = 0;
  // A request cut off by the deadline may still be received by the service and answered to no one, and the spool would then
  // send it again. So a batch starts only when the budget left holds at least the time the last batch took.
  while (deadline - Date.now() >= Math.max(lastBatchMs, MIN_NEXT_BATCH_MS)) {
    const pending = readSpool(root);
    if (pending.length === 0) return;
    const started = Date.now();
    const result = await sendBatch(root, config, pending.slice(0, BATCH_ENVELOPES), fetchImpl, deadline);
    lastBatchMs = Date.now() - started;
    if (result.done > 0) writeSpool(root, pending.slice(result.done));
    if (result.stop) {
      if (result.stop.retryAfterS !== undefined) {
        writeRemoteState(root, { retryAfter: now + result.stop.retryAfterS * 1000 });
      }
      return;
    }
  }
}

/**
 * One captured tool call: queued in the inbox, then sent as far as the capture budget allows by the holder of the spool lock.
 * Off-record sessions and an envelope over ENVELOPE_BYTES write nothing. Never throws.
 */
export async function captureRemoteEvent(input: {
  payload: unknown;
  root: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  try {
    const config = loadRemoteIngestConfig(input.env ?? process.env);
    if (config === null) return;
    const now = input.now ?? Date.now();
    const deadline = Date.now() + CAPTURE_BUDGET_MS;
    // The project is the git top level of the directory, as the state root is: a hook run in a subdirectory writes to the
    // spool of the repository and names the same project.
    const root = getWorktreeRoot(input.root) ?? input.root;
    const envelope = remoteEnvelopeOf(input.payload, root, now);
    if (envelope === null) return;
    // An off-record session (OMC_OFF_RECORD=1 and its marker) sends nothing.
    if (offRecordSwitchOn(input.env ?? process.env) && offRecordMarkedSync(envelope.session_id, input.env ?? process.env)) return;
    const line = JSON.stringify(envelope);
    if (Buffer.byteLength(line, 'utf8') > ENVELOPE_BYTES) {
      appendRow(root, { ts: new Date(now).toISOString(), session_id: envelope.session_id, event: 'remote_dropped', reason: 'oversize' });
      return;
    }
    queueEnvelope(root, line);
    const lock = acquireFileLockSync(lockPathFor(remoteSpoolPath(root)), {
      timeoutMs: Math.max(0, deadline - Date.now()),
      staleLockMs: LOCK_STALE_MS,
    });
    // No lock in time: another hook holds it and merges this envelope into the spool, or the next call does.
    if (lock === null) return;
    try {
      await flushRemoteSpool(root, config, now, input.fetchImpl ?? fetch, deadline);
    } finally {
      releaseFileLockSync(lock);
    }
  } catch {
    // The capture never fails: a broken spool or a refused send leaves the tool call untouched.
  }
}
