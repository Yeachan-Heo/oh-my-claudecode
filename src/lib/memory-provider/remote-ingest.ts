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

import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { endpointAllowed } from '../../hooks/memory-recall/judge.js';
import { offRecordMarkedSync, offRecordSwitchOn } from '../../../scripts/lib/off-record-gate.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';
import { externalForbidden } from '../external-policy.js';
import { atomicWriteFileSync } from '../atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync, type FileLockHandle } from '../file-lock.js';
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
/**
 * dropped.jsonl keeps this many rows with a body (a refused envelope) and this many rows without one (pauses, the cap of the
 * spool). Each group keeps its newest rows, so neither kind pushes out the other.
 */
const DROPPED_ROWS_WITH_BODY = 500;
const DROPPED_ROWS_WITHOUT_BODY = 100;
/** Refusals in a row with no envelope accepted between them stop the send. The refusals then stay in the spool. */
const REFUSALS_BEFORE_PAUSE = 3;
/** The pause after such a stop: 60 s, doubled at each further stop with no envelope accepted in between, at most 15 min. */
const PAUSE_FIRST_S = 60;
const PAUSE_MAX_S = 900;
const RETRY_AFTER_DEFAULT_S = 60;
// The key variable must carry the OMC_MEMORY_ prefix, as the judge key does (JUDGE_KEY_NAME in judge.ts): project settings can set
// any variable, and a name outside the prefix (OMC_TELEGRAM_BOT_TOKEN, GITHUB_TOKEN) would send another tool's token to the remote address.
const KEY_ENV_NAME = /^OMC_MEMORY_[A-Z0-9_]+$/;
// A name the notice may print: a plain identifier, so no control character reaches the terminal.
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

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
  if (!KEY_ENV_NAME.test(keyEnv) || !endpointAllowed(raw)) return null;
  const url = new URL(raw);
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') return null;
  if (url.username !== '' || url.password !== '') return null;
  const key = String(env[keyEnv] ?? '').trim();
  return key === '' ? null : { origin: url.origin, key };
}

/**
 * The notice for a key variable name that KEY_ENV_NAME refuses, or null when the switch is off, the name is empty or the name is
 * accepted. The notice names the variable only when that variable is set and its name is a plain identifier: a key pasted into the
 * name setting names no variable, so it never reaches the notice. The value of the variable is never read.
 */
export function refusedKeyNameNotice(env: NodeJS.ProcessEnv = process.env): string | null {
  if (String(env.OMC_MEMORY_REMOTE_INGEST ?? '').trim() !== '1') return null;
  const keyEnv = String(env.OMC_MEMORY_REMOTE_KEY_ENV ?? '').trim();
  if (keyEnv === '' || KEY_ENV_NAME.test(keyEnv)) return null;
  const what = PLAIN_NAME.test(keyEnv) && Object.hasOwn(env, keyEnv)
    ? `OMC_MEMORY_REMOTE_KEY_ENV names "${keyEnv}", which does not match OMC_MEMORY_[A-Z0-9_]+`
    : 'OMC_MEMORY_REMOTE_KEY_ENV does not name a variable of the form OMC_MEMORY_[A-Z0-9_]+ (its value is not shown)';
  return `[omc remote memory] ${what}. No event is sent. Store the key under a name that starts with OMC_MEMORY_ and set OMC_MEMORY_REMOTE_KEY_ENV to that name.`;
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

// The stored secret literals are masked string by string, before the value is written as JSON. Then private blocks go, then the
// pattern masking reads what is left: a secret inside a private block never reaches the spool.
function fieldText(value: unknown, literals: readonly string[]): string {
  const masked = maskStoredSecretsIn(value, literals);
  const text = masked === undefined ? '' : typeof masked === 'string' ? masked : JSON.stringify(masked) ?? '';
  return capBytes(maskSecrets(stripPrivate(text)), FIELD_BYTES);
}

/** The envelope of one hook payload, or null for a payload without a tool name or a session. */
export function remoteEnvelopeOf(payload: unknown, root: string, now: number, literals: readonly string[] = []): RemoteEnvelope | null {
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
      tool_input: fieldText(fields.tool_input, literals),
      tool_response: fieldText(fields.tool_response, literals),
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

/**
 * A row holds an envelope when it records a refused one, and then that envelope is in no other file. JSON.stringify writes no
 * space after the colon, and a quote inside a string is escaped, so this key cannot occur inside any other value of a row.
 */
function hasBody(line: string): boolean {
  return line.includes('"envelope":');
}

/**
 * Keeps the newest DROPPED_ROWS_WITH_BODY rows with a body and the newest DROPPED_ROWS_WITHOUT_BODY rows without one, in the
 * order of the file. The two groups are capped apart, so a trimmed spool never removes a refused envelope, and a refused
 * envelope never removes the row of a trim.
 */
function capRows(lines: string[]): string[] {
  const withBody = lines.filter(hasBody).length;
  let dropWithBody = Math.max(0, withBody - DROPPED_ROWS_WITH_BODY);
  let dropWithoutBody = Math.max(0, lines.length - withBody - DROPPED_ROWS_WITHOUT_BODY);
  return lines.filter((line) => {
    if (hasBody(line)) {
      if (dropWithBody === 0) return true;
      dropWithBody -= 1;
      return false;
    }
    if (dropWithoutBody === 0) return true;
    dropWithoutBody -= 1;
    return false;
  });
}

/**
 * Appends rows to dropped.jsonl, capped by capRows. The rows hold envelopes, so the file is replaced atomically, and the atomic
 * write makes it private (0600). Caller holds the spool lock.
 */
function appendRows(root: string, rows: Record<string, unknown>[]): void {
  if (rows.length === 0) return;
  mkdirSync(remoteDirOf(root), { recursive: true });
  const path = join(remoteDirOf(root), 'dropped.jsonl');
  const kept = existsSync(path) ? readFileSync(path, 'utf-8').split('\n').filter(line => line.trim() !== '') : [];
  const lines = capRows([...kept, ...rows.map(row => JSON.stringify(row))]);
  atomicWriteFileSync(path, `${lines.join('\n')}\n`);
}

// The envelope of a spool line for a row of dropped.jsonl; a line that is not JSON is kept as text.
function envelopeValue(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return line;
  }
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

/**
 * Moves the inbox into the spool, oldest first. The cap drops the oldest envelopes of the head, with a row of their count.
 * Caller holds the spool lock.
 */
function mergeInbox(root: string): void {
  const dir = inboxDirOf(root);
  if (!existsSync(dir)) return;
  const files = readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort();
  if (files.length === 0) return;
  const lines = readSpool(root);
  for (const file of files) {
    lines.push(...readFileSync(join(dir, file), 'utf-8').split('\n').filter(line => line.trim() !== ''));
  }
  const trimmed = Math.max(0, lines.length - MAX_SPOOL_ENVELOPES);
  if (trimmed > 0) {
    appendRows(root, [{ ts: new Date().toISOString(), event: 'remote_dropped', reason: 'spool_full', count: trimmed }]);
    lines.splice(0, trimmed);
  }
  writeSpool(root, lines);
  for (const file of files) rmSync(join(dir, file), { force: true });
}

/**
 * The send-time gate of the spool: an envelope of a session that is off-record now leaves the spool unsent, and the fields of the
 * others are masked again with what is known at the send. A line that needs no change keeps its bytes, and so its hash. A line
 * that is not an envelope is left as it is. Caller holds the spool lock.
 */
function gateSpool(root: string, env: NodeJS.ProcessEnv, literals: readonly string[], now: number): void {
  const lines = readSpool(root);
  const kept: string[] = [];
  let offRecord = 0;
  let changed = false;
  for (const line of lines) {
    const envelope = envelopeValue(line) as Partial<RemoteEnvelope> | null;
    const payload = envelope?.payload;
    if (!payload || typeof envelope.session_id !== 'string') {
      kept.push(line);
      continue;
    }
    if (offRecordSwitchOn(env) && offRecordMarkedSync(envelope.session_id, env)) {
      offRecord += 1;
      changed = true;
      continue;
    }
    const input = fieldText(payload.tool_input, literals);
    const response = fieldText(payload.tool_response, literals);
    if (input === payload.tool_input && response === payload.tool_response) {
      kept.push(line);
      continue;
    }
    changed = true;
    kept.push(JSON.stringify({ ...envelope, payload: { ...payload, tool_input: input, tool_response: response } }));
  }
  if (!changed) return;
  if (offRecord > 0) appendRows(root, [{ ts: new Date(now).toISOString(), event: 'remote_dropped', reason: 'off_record', count: offRecord }]);
  writeSpool(root, kept);
}

/** A refused envelope that stays at the head of the spool: the hash of its line, and the status it was refused with. */
interface Held {
  sha: string;
  status: number;
}

interface RemoteState {
  /** Epoch ms before which nothing is sent (a 429 answer, or a pause after refusals). */
  retryAfter: number;
  /** The length of the last pause after refusals, in seconds; 0 once an envelope has been accepted. */
  pauseS: number;
  /** Refusals in a row since the last accepted envelope, over all calls. */
  refusals: number;
  /** The refused envelopes that stay at the head of the spool, oldest first. A line is held by its hash, never by its position. */
  held: Held[];
}

function readRemoteState(root: string): RemoteState {
  const path = join(remoteDirOf(root), 'state.json');
  const fresh: RemoteState = { retryAfter: 0, pauseS: 0, refusals: 0, held: [] };
  if (!existsSync(path)) return fresh;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    return {
      retryAfter: typeof parsed.retryAfter === 'number' ? parsed.retryAfter : 0,
      pauseS: typeof parsed.pauseS === 'number' ? parsed.pauseS : 0,
      refusals: typeof parsed.refusals === 'number' ? parsed.refusals : 0,
      held: Array.isArray(parsed.held) ? parsed.held.filter(isHeld) : [],
    };
  } catch {
    return fresh;
  }
}

function isHeld(value: unknown): value is Held {
  if (typeof value !== 'object' || value === null) return false;
  const { sha, status } = value as Record<string, unknown>;
  return typeof sha === 'string' && typeof status === 'number';
}

function lineSha(line: string): string {
  return createHash('sha256').update(line).digest('hex');
}

/**
 * The held head of the spool: the leading lines whose hash the state holds, with their statuses. A line is held by its hash alone,
 * never by its position. A state left behind by a crash, by the cap or by an edit by hand names lines that are gone; the lines
 * that are left are held only when the state names them.
 */
function heldHead(lines: string[], held: Held[]): Held[] {
  const statusOf = new Map<string, number>(held.map((entry): [string, number] => [entry.sha, entry.status]));
  const head: Held[] = [];
  for (const line of lines) {
    const sha = lineSha(line);
    const status = statusOf.get(sha);
    if (status === undefined) break;
    head.push({ sha, status });
  }
  return head;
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

/** The status the service gave one envelope of a batch: 202 accepted, 400 or 422 refused as malformed, 413 refused as too large. */
type Verdict = 202 | 400 | 413 | 422;

/** The refusals in a row, counted over all calls; the limit stops the send. */
interface Run {
  refusals: number;
}

interface Probe {
  /** The statuses of the leading envelopes that were resolved, in order. */
  verdicts: Verdict[];
  /** Set when sending must stop: a failure, a wait the service asked for, or the refusals limit. */
  stop: { kind: 'failed' } | { kind: 'retry'; retryAfterS: number } | { kind: 'refusals' } | null;
}

// A batch the service refuses as too large, or with 400 or 422, is split in halves, down to one envelope. The resolved part
// is always a prefix, because the left half is resolved before the right one is sent.
async function probe(config: RemoteIngestConfig, lines: string[], fetchImpl: typeof fetch, deadline: number, run: Run): Promise<Probe> {
  const answer = await post(config, lines, fetchImpl, deadline);
  if (answer.status === 202) {
    run.refusals = 0;
    return { verdicts: lines.map((): Verdict => 202), stop: null };
  }
  if (answer.status === 429) return { verdicts: [], stop: { kind: 'retry', retryAfterS: answer.retryAfterS } };
  if (answer.status === 'failed') return { verdicts: [], stop: { kind: 'failed' } };
  if (lines.length === 1) {
    run.refusals += 1;
    return { verdicts: [answer.status], stop: run.refusals >= REFUSALS_BEFORE_PAUSE ? { kind: 'refusals' } : null };
  }
  const middle = Math.ceil(lines.length / 2);
  const left = await probe(config, lines.slice(0, middle), fetchImpl, deadline, run);
  if (left.stop) return left;
  const right = await probe(config, lines.slice(middle), fetchImpl, deadline, run);
  return { verdicts: [...left.verdicts, ...right.verdicts], stop: right.stop };
}

// Applies the verdicts of one batch to the spool. An accepted envelope leaves the spool. A refused one leaves it too, with its
// body and reason in dropped.jsonl, even when nothing else in the batch was accepted. The exception is the run of refusals that
// stopped the send (paused): it stays at the head of the spool, because the service may be the one that is wrong. An accepted
// envelope proves that the service works, so it settles the refusals before it, the held head included.
function settle(root: string, state: RemoteState, pending: string[], start: number, batch: string[], verdicts: Verdict[], paused: boolean): void {
  if (verdicts.length === 0) return;
  const last = verdicts.lastIndexOf(202);
  const removed = paused ? last + 1 : verdicts.length;
  const stamp = new Date().toISOString();
  const refused = (line: string, status: number): Record<string, unknown> => ({
    ts: stamp,
    event: 'remote_dropped',
    reason: status === 413 ? 'too_large' : 'rejected',
    http_status: status,
    envelope: envelopeValue(line),
  });
  const rows: Record<string, unknown>[] = [];
  if (last >= 0) state.held.forEach((entry, i) => rows.push(refused(pending[i], entry.status)));
  for (let i = 0; i < removed; i++) if (verdicts[i] !== 202) rows.push(refused(batch[i], verdicts[i]));
  // The rows first, so a crash between the two writes loses no envelope. It leaves the spool as it was: the envelopes of this batch,
  // the accepted ones too, are sent again, and the rows of the refused ones are written twice.
  appendRows(root, rows);
  const keptLines = paused ? batch.slice(last + 1, verdicts.length) : [];
  const kept: Held[] = keptLines.map((line, i) => ({ sha: lineSha(line), status: verdicts[last + 1 + i] }));
  const head = last >= 0 ? [] : pending.slice(0, start);
  writeSpool(root, [...head, ...keptLines, ...pending.slice(start + verdicts.length)]);
  state.held = last >= 0 ? kept : [...state.held, ...kept];
  if (last >= 0) state.pauseS = 0;
}

/**
 * Sends the spool, oldest first, in batches, while the budget left holds the next batch (MIN_NEXT_BATCH_MS). An accepted envelope
 * leaves the spool, and so does a refused one (settle). Three refusals in a row with no envelope accepted between them stop the
 * send: they stay at the head of the spool, the next calls start after them, and nothing is sent before the pause ends. A wait
 * from a 429 answer is kept in the state file the same way. Nothing is sent with disableExternalLLM, or while the secret store
 * cannot be read; off-record sessions and the masking are applied to the spool before the send (gateSpool). `cwd` decides the
 * switch together with `root` (see externalForbidden). Caller holds the spool lock.
 */
export async function flushRemoteSpool(
  root: string,
  config: RemoteIngestConfig,
  now: number,
  fetchImpl: typeof fetch,
  deadline: number,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = root,
): Promise<void> {
  if (externalForbidden(cwd, root)) return;
  const secrets = loadSecretLiterals();
  if (secrets.notice !== '' || secrets.withheld !== '') return;
  const state = readRemoteState(root);
  const before = JSON.stringify(state);
  mergeInbox(root);
  gateSpool(root, env, secrets.literals, now);
  state.held = heldHead(readSpool(root), state.held);
  const run: Run = { refusals: state.refusals };
  if (state.retryAfter <= now) {
    let lastBatchMs = 0;
    // A request cut off by the deadline may still be received by the service and answered to no one, and the spool would then
    // send it again. So a batch starts only when the budget left holds at least the time the last batch took.
    while (deadline - Date.now() >= Math.max(lastBatchMs, MIN_NEXT_BATCH_MS)) {
      const pending = readSpool(root);
      const start = state.held.length;
      if (pending.length <= start) break;
      const batch = pending.slice(start, start + BATCH_ENVELOPES);
      const started = Date.now();
      const result = await probe(config, batch, fetchImpl, deadline, run);
      lastBatchMs = Date.now() - started;
      const paused = result.stop?.kind === 'refusals';
      settle(root, state, pending, start, batch, result.verdicts, paused);
      if (result.stop?.kind === 'retry') state.retryAfter = now + result.stop.retryAfterS * 1000;
      if (paused) {
        state.pauseS = state.pauseS === 0 ? PAUSE_FIRST_S : Math.min(state.pauseS * 2, PAUSE_MAX_S);
        state.retryAfter = now + state.pauseS * 1000;
        appendRows(root, [{
          ts: new Date(now).toISOString(),
          event: 'remote_paused',
          reason: 'refused_in_a_row',
          refusals: run.refusals,
          retry_after_s: state.pauseS,
        }]);
      }
      if (result.stop) break;
    }
  }
  state.refusals = run.refusals;
  if (JSON.stringify(state) !== before) writeRemoteState(root, state);
}

function acquireSpoolLock(root: string, deadline: number): FileLockHandle | null {
  return acquireFileLockSync(lockPathFor(remoteSpoolPath(root)), {
    timeoutMs: Math.max(0, deadline - Date.now()),
    staleLockMs: LOCK_STALE_MS,
  });
}

/**
 * One captured tool call: queued in the inbox, then sent as far as the capture budget allows by the holder of the spool lock.
 * Off-record sessions, disableExternalLLM (see externalForbidden, with `cwd` defaulting to `root`), a call whose secrets cannot be
 * masked and an envelope over ENVELOPE_BYTES write no envelope. Never throws.
 */
export async function captureRemoteEvent(input: {
  payload: unknown;
  root: string;
  /** The working directory of the call; it defaults to `root`. */
  cwd?: string;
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
    const cwd = input.cwd ?? input.root;
    // The security policy that keeps data on this machine queues nothing.
    if (externalForbidden(cwd, root)) return;
    // As the other captures: nothing while the stored secrets cannot be read or the output of the call is withheld.
    const secrets = loadSecretLiterals((input.payload as { tool_input?: unknown } | null)?.tool_input);
    if (secrets.notice !== '' || secrets.withheld !== '') return;
    const envelope = remoteEnvelopeOf(input.payload, root, now, secrets.literals);
    if (envelope === null) return;
    // An off-record session (OMC_OFF_RECORD=1 and its marker) sends nothing.
    if (offRecordSwitchOn(input.env ?? process.env) && offRecordMarkedSync(envelope.session_id, input.env ?? process.env)) return;
    const line = JSON.stringify(envelope);
    if (Buffer.byteLength(line, 'utf8') > ENVELOPE_BYTES) {
      // Every row of dropped.jsonl is written under the spool lock. Without the lock in time the row is not written; the envelope
      // is dropped either way.
      const rowLock = acquireSpoolLock(root, deadline);
      if (rowLock !== null) {
        try {
          appendRows(root, [{ ts: new Date(now).toISOString(), session_id: envelope.session_id, event: 'remote_dropped', reason: 'oversize' }]);
        } finally {
          releaseFileLockSync(rowLock);
        }
      }
      return;
    }
    queueEnvelope(root, line);
    const lock = acquireSpoolLock(root, deadline);
    // No lock in time: another hook holds it and merges this envelope into the spool, or the next call does.
    if (lock === null) return;
    try {
      await flushRemoteSpool(root, config, now, input.fetchImpl ?? fetch, deadline, input.env ?? process.env, cwd);
    } finally {
      releaseFileLockSync(lock);
    }
  } catch {
    // The capture never fails: a broken spool or a refused send leaves the tool call untouched.
  }
}
