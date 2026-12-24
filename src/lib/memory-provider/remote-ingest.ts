/**
 * Remote event spool of the tool-call capture (OMC_MEMORY_REMOTE_INGEST=1, with OMC_MEMORY_REMOTE_URL and the name of the
 * environment variable that holds the key in OMC_MEMORY_REMOTE_KEY_ENV). Each captured tool call is written as one envelope
 * line to a spool file, after the private blocks are removed and the secrets are masked; then the spool is sent in batches,
 * oldest first, to POST /api/hooks/ingest. Nothing is sent or written for an off-record session. A failed send keeps the
 * spool for the next call; the capture never fails.
 *
 * Source of the request shape and the answers (202 removes the batch, 413 splits it, 429 waits Retry-After): claude-mem
 * (Apache-2.0), cowork/PRO-ENDPOINT-SPEC.md, section 1.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { endpointAllowed } from '../../hooks/memory-recall/judge.js';
import { offRecordMarkedSync, offRecordSwitchOn } from '../../../scripts/lib/off-record-gate.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { atomicWriteFileSync } from '../atomic-write.js';
import { getOmcRoot } from '../worktree-paths.js';

/** Each payload field, in bytes, after the masking. */
export const FIELD_BYTES = 16 * 1024;
/** One envelope, in bytes. A larger envelope is dropped with a row. The request body limit of the service is 256 KB. */
export const ENVELOPE_BYTES = 256 * 1024;
const BATCH_ENVELOPES = 20;
const REQUEST_TIMEOUT_MS = 2000;
/** The whole send of one capture, so that the hook stays within its time limit. */
const FLUSH_BUDGET_MS = 2000;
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
  appendFileSync(join(remoteDirOf(root), 'dropped.jsonl'), `${JSON.stringify(row)}\n`);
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

type Answer = { status: 202 } | { status: 413 } | { status: 429; retryAfterS: number } | { status: 'failed' };

async function post(config: RemoteIngestConfig, lines: string[], fetchImpl: typeof fetch): Promise<Answer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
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
    if (response.status === 202) return { status: 202 };
    if (response.status === 413) return { status: 413 };
    if (response.status === 429) {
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
  /** The leading envelopes that are done (accepted, or dropped as too large): they leave the spool. */
  done: number;
  /** Set when sending must stop: a failure, or a wait the service asked for. */
  stop: { retryAfterS?: number } | null;
}

// A batch the service refuses as too large is split in halves, down to one envelope. The envelopes of a batch are sent in
// order, so the done part is always a prefix.
async function sendBatch(root: string, config: RemoteIngestConfig, lines: string[], fetchImpl: typeof fetch): Promise<SendResult> {
  const answer = await post(config, lines, fetchImpl);
  if (answer.status === 202) return { done: lines.length, stop: null };
  if (answer.status === 429) return { done: 0, stop: { retryAfterS: answer.retryAfterS } };
  if (answer.status === 'failed') return { done: 0, stop: {} };
  if (lines.length === 1) {
    appendRow(root, { ts: new Date().toISOString(), event: 'remote_dropped', reason: 'too_large' });
    return { done: 1, stop: null };
  }
  const middle = Math.ceil(lines.length / 2);
  const left = await sendBatch(root, config, lines.slice(0, middle), fetchImpl);
  if (left.stop) return { done: left.done, stop: left.stop };
  const right = await sendBatch(root, config, lines.slice(middle), fetchImpl);
  return { done: left.done + right.done, stop: right.stop };
}

/**
 * Sends the spool, oldest first, in batches, within FLUSH_BUDGET_MS. An accepted batch leaves the spool. A wait from a 429
 * answer is kept in the state file: nothing is sent before it ends.
 */
export async function flushRemoteSpool(root: string, config: RemoteIngestConfig, now: number, fetchImpl: typeof fetch): Promise<void> {
  const started = Date.now();
  if (readRemoteState(root).retryAfter > now) return;
  while (Date.now() - started < FLUSH_BUDGET_MS) {
    const pending = readSpool(root);
    if (pending.length === 0) return;
    const result = await sendBatch(root, config, pending.slice(0, BATCH_ENVELOPES), fetchImpl);
    if (result.done > 0) writeSpool(root, readSpool(root).slice(result.done));
    if (result.stop) {
      if (result.stop.retryAfterS !== undefined) {
        writeRemoteState(root, { retryAfter: now + result.stop.retryAfterS * 1000 });
      }
      return;
    }
  }
}

/**
 * One captured tool call: appended to the spool and sent as far as the budget allows. Off-record sessions and an envelope
 * over ENVELOPE_BYTES write nothing. Never throws.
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
    const envelope = remoteEnvelopeOf(input.payload, input.root, now);
    if (envelope === null) return;
    // An off-record session (OMC_OFF_RECORD=1 and its marker) sends nothing.
    if (offRecordSwitchOn(input.env ?? process.env) && offRecordMarkedSync(envelope.session_id, input.env ?? process.env)) return;
    const line = JSON.stringify(envelope);
    if (Buffer.byteLength(line, 'utf8') > ENVELOPE_BYTES) {
      appendRow(input.root, { ts: new Date(now).toISOString(), session_id: envelope.session_id, event: 'remote_dropped', reason: 'oversize' });
      return;
    }
    mkdirSync(remoteDirOf(input.root), { recursive: true });
    appendFileSync(remoteSpoolPath(input.root), `${line}\n`);
    await flushRemoteSpool(input.root, config, now, input.fetchImpl ?? fetch);
  } catch {
    // The capture never fails: a broken spool or a refused send leaves the tool call untouched.
  }
}
