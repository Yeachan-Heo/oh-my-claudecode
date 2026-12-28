/**
 * Sending side of A2A: one message to an accepted peer, signed with this instance's identity. With OMC_A2A_GUARD=1 the text
 * goes through the guard before it leaves, and it travels as a sealed envelope both ways. The request goes to the peer's
 * address from the trust file; no other address is ever used.
 *
 * The peer answers SendMessage at once with the task in state working. This side then reads the task with GetTask until it
 * is no longer working, or until TASK_WAIT_MS passes. Every reply from the peer is checked against the peer's key, and with the
 * guard on, the reply is opened and checked by the guard too. A task view from the peer is used only when its ids are UUIDs and
 * its state is an A2A state. The error or refusal text a peer writes is shown only after the guard has passed it, with the guard on;
 * otherwise only the reason is shown.
 *
 * With an idempotency key the send is recorded in the effect journal (scope `a2a-<peer>`). The guard runs before the record
 * is written, so a message the guard blocks leaves no record. A replay under the same key reads the stored task and sends
 * nothing. A send with no recorded task is not sent again: its outcome is unknown. The keyed send and the cancel are tried
 * once, not ATTEMPTS times.
 */

import { randomUUID } from 'node:crypto';
import { beginEffect, readEffectRecord, sha256Hex, transitionEffect } from '../features/effect-journal/journal.js';
import type { EffectReceipt } from '../features/effect-journal/types.js';
import { open, readChannel, seal, type Envelope } from './channel.js';
import { checkMessage, guardEnabled } from './guard.js';
import { rpcMethods } from './rpc.js';
import { A2A_PATH, REPLY_SIGNATURE_HEADER, signedHeaders, verifyReply } from './request-sig.js';
import { isUuid } from './tasks.js';
import { cardOf, readIdentity, readTrust, type Identity, type TrustedPeer } from './trust.js';

const REQUEST_TIMEOUT_MS = 120_000;
/** Longest wait for a task. The peer's own limits add up to less: guard on the message, core, guard on the reply. */
const TASK_WAIT_MS = 600_000;
const POLL_INTERVAL_MS = 1_000;
/** Attempts of one request. A retry repeats the same messageId, so the peer returns the task it already has. */
const ATTEMPTS = 3;
/** The task states of the A2A protocol. A state outside this list is refused. */
const A2A_STATES: ReadonlyArray<string> = [
  'submitted',
  'working',
  'input-required',
  'completed',
  'canceled',
  'failed',
  'rejected',
  'auth-required',
  'unknown',
];

export class PeerNotApprovedError extends Error {
  constructor() {
    super('peer-not-approved');
  }
}

export class BlockedByGuardError extends Error {}

/** A refusal that the peer put in its own words. The tool frames it as untrusted text. */
export class PeerTextError extends Error {
  constructor(
    readonly peer: string,
    readonly detail: string,
    /** The peer decided not to take the request: HTTP 403, or a JSON-RPC error in a 2xx answer. Any other status is a failure. */
    readonly refused: boolean,
  ) {
    super(`peer ${peer} refused the message`);
  }
}

/** A knock that the peer refused. The refusal stands for this card, so the caller stops knocking. */
export class KnockRefusedError extends Error {}

/** The key was used before with another message. Nothing was sent. */
export class IdempotencyConflictError extends Error {
  constructor() {
    super('idempotency_conflict: this key was used with another message; nothing was sent');
  }
}

/** The send under this key has no recorded task. It is not sent again, so its outcome stays unknown. */
export class OutcomeUnknownError extends Error {
  constructor() {
    super('outcome_unknown: the send under this key has no recorded task; it was not sent again');
  }
}

export interface A2aSendOptions {
  stateDir: string;
  peer: string;
  text: string;
  contextId?: string;
  messageId?: string;
  /** Send at most once under this key; it replaces messageId. */
  idempotencyKey?: string;
  env: NodeJS.ProcessEnv;
}

export interface A2aSendResult {
  taskId: string;
  contextId: string;
  /** The A2A task state: working, input-required (held or a question), completed, failed or canceled. */
  state: string;
  /** The reply, when the peer sent one for this state. */
  reply?: string;
  /** The error the peer gave for a failed task. */
  error?: string;
}

/**
 * The task of a key as the peer reports it now: a read, never a send. A cancel whose outcome cannot be read back is
 * `cancel_unknown`, with the task id of the key.
 */
export type StoredPeerTask =
  | { kind: 'not_found' }
  | { kind: 'refused' }
  | { kind: 'outcome_unknown' }
  | { kind: 'cancel_unknown'; taskId: string }
  | ({ kind: 'task' } & A2aSendResult);

interface TaskView {
  id: string;
  contextId: string;
  status: { state: string };
  reply?: string;
  sealed?: unknown;
  error?: string;
}

interface RpcResponse {
  result?: TaskView;
  error?: { message: string } | string;
}

/**
 * Asks the instance at `address` to accept this one: a signed knock carrying this instance's card. The peer keeps it as pending
 * until its owner accepts it; a known instance gets its current status back. A refusal throws KnockRefusedError; a peer that is
 * down or fails (HTTP 5xx) or a network error throws any other error, and the caller knocks again.
 */
export async function sendKnock(options: {
  stateDir: string;
  address: string;
  env: NodeJS.ProcessEnv;
}): Promise<string> {
  const identity = readIdentity(options.stateDir);
  if (!identity) throw new Error('no identity in this state dir; run omc a2a id first');
  const channelKey = guardEnabled(options.env) ? readChannel(options.stateDir)?.publicKey : undefined;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'omc/knock', params: { card: cardOf(identity, channelKey) } });
  const response = await fetch(`${options.address.replace(/\/$/, '')}${A2A_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...signedHeaders(identity, A2A_PATH, body, ''),
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = (await response.json()) as RpcResponse & { result?: { status?: string } };
  if (!response.ok || json.error || typeof json.result?.status !== 'string') {
    if (response.status >= 500) throw new Error(`the peer failed the knock: HTTP ${response.status}`);
    const detail = typeof json.error === 'string' ? json.error : json.error?.message;
    const reason = typeof detail === 'string' ? detail : `HTTP ${response.status}`;
    throw new KnockRefusedError(visibleControls(reason.slice(0, 200), { singleLine: true }));
  }
  return json.result.status;
}

/**
 * Writes C0 and C1 control characters, ESC and DEL as \xNN, so text a peer sent cannot hide or rewrite what the owner reads in a
 * terminal. Newline and tab stay as they are in a text of several lines. With `singleLine` they are written as \xNN too, for a field
 * printed on one line, so a peer cannot start a second line of output.
 */
export function visibleControls(text: string, options: { singleLine?: boolean } = {}): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const layout = !options.singleLine && (code === 0x09 || code === 0x0a);
    const control = (code < 0x20 && !layout) || (code >= 0x7f && code <= 0x9f);
    out += control ? `\\x${code.toString(16).padStart(2, '0')}` : char;
  }
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The task view a peer sent, checked before any of its fields is used: the id and the contextId are UUIDs, and the state is an
 * A2A state, and the reply and the error, when present, are strings. The messages name the field and never its value.
 */
function checkedView(peer: string, view: TaskView): TaskView {
  if (!isUuid(view.id)) throw new Error(`peer ${peer} sent a task id that is not a UUID`);
  if (!isUuid(view.contextId)) throw new Error(`peer ${peer} sent a contextId that is not a UUID`);
  const state: unknown = (view as { status?: { state?: unknown } }).status?.state;
  if (typeof state !== 'string' || !A2A_STATES.includes(state)) {
    throw new Error(`peer ${peer} sent a task state that is not an A2A state`);
  }
  for (const field of ['reply', 'error'] as const) {
    if (view[field] !== undefined && typeof view[field] !== 'string') throw new Error(`peer ${peer} sent a non-string ${field}`);
  }
  return view;
}

/**
 * One signed JSON-RPC call to the peer. The reply must carry the peer's signature over this request. The result is returned as sent:
 * the caller checks its shape after the retry, so a malformed reply is never sent again.
 */
async function rpcCall(
  peer: TrustedPeer,
  identity: Identity,
  address: string,
  method: string,
  params: Record<string, unknown>,
): Promise<TaskView> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const headers = signedHeaders(identity, A2A_PATH, body, peer.publicKey);
  const response = await fetch(`${address}${A2A_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  const replySignature = response.headers.get(REPLY_SIGNATURE_HEADER);
  if (!replySignature || !verifyReply(peer.publicKey, headers['x-a2a-sig'], text, replySignature)) {
    throw new Error(`peer ${peer.name} sent a reply that its key does not sign`);
  }
  const json = JSON.parse(text) as RpcResponse;
  if (!response.ok || !json.result) {
    const detail = typeof json.error === 'string' ? json.error : (json.error?.message ?? `HTTP ${response.status}`);
    throw new PeerTextError(peer.name, detail, response.ok || response.status === 403);
  }
  return json.result;
}

/**
 * Repeats a call that failed in transit. A refusal from the peer is final and is not repeated. A reply of the wrong shape is not a
 * transit failure, so `call` checks it only after this returns.
 */
async function callWithRetry<T>(call: () => Promise<T>, attempts: number): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (error instanceof PeerTextError || attempt >= attempts) throw error;
    }
  }
}

/** The reply of a task that carries one: opened and checked by the guard when it is on. */
async function replyOf(options: { stateDir: string; env: NodeJS.ProcessEnv }, peer: TrustedPeer, view: TaskView): Promise<string> {
  if (!guardEnabled(options.env)) {
    if (view.reply === undefined) throw new Error(`peer ${peer.name} sent only a sealed reply: set OMC_A2A_GUARD=1 here too`);
    return view.reply;
  }
  const keys = readChannel(options.stateDir);
  if (!keys || typeof view.sealed !== 'object' || view.sealed === null) {
    throw new Error(`peer ${peer.name} sent no sealed reply`);
  }
  const text = open(view.sealed as Envelope, keys.privateKey);
  const verdict = await checkMessage(text, options.env);
  if (!verdict.ok) {
    throw new BlockedByGuardError(`blocked-by-guard: the reply from peer ${peer.name} was withheld (${verdict.reason})`);
  }
  return text;
}

/** An accepted peer with an address, and the signed calls to it. */
interface PeerLink {
  stateDir: string;
  identity: Identity;
  peer: TrustedPeer;
  guard: boolean;
  env: NodeJS.ProcessEnv;
  /** With the guard on, peer text that the guard does not pass shows only the reason. */
  screened(text: string): Promise<string>;
  /** One signed call; a refusal the peer wrote is screened before it leaves. */
  call(method: string, params: Record<string, unknown>, attempts?: number): Promise<TaskView>;
}

function linkTo(options: { stateDir: string; peer: string; env: NodeJS.ProcessEnv }): PeerLink {
  const identity = readIdentity(options.stateDir);
  if (!identity) throw new Error('no identity in this state dir; run omc a2a id first');
  const peer = readTrust(options.stateDir).peers.find((entry) => entry.name === options.peer && entry.status === 'accepted');
  if (!peer) throw new PeerNotApprovedError();
  if (!peer.address) throw new Error(`peer ${peer.name} has no address`);
  const address = peer.address.replace(/\/$/, '');
  const guard = guardEnabled(options.env);
  const screened = async (text: string): Promise<string> => {
    if (!guard) return text;
    const verdict = await checkMessage(text, options.env);
    return verdict.ok ? text : `withheld (${verdict.reason})`;
  };
  const call = (method: string, params: Record<string, unknown>, attempts: number = ATTEMPTS): Promise<TaskView> =>
    callWithRetry(() => rpcCall(peer, identity, address, method, params), attempts)
      .then((view) => checkedView(peer.name, view))
      .catch(async (error: unknown) => {
        if (error instanceof PeerTextError) throw new PeerTextError(peer.name, await screened(error.detail), error.refused);
        throw error;
      });
  return { stateDir: options.stateDir, identity, peer, guard, env: options.env, screened, call };
}

/** Reads the task until it is no longer working, or until TASK_WAIT_MS passes. */
async function untilSettled(link: PeerLink, first: TaskView): Promise<TaskView> {
  let view = first;
  const deadline = Date.now() + TASK_WAIT_MS;
  while (view.status.state === 'working' && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    view = await link.call('GetTask', { id: first.id });
  }
  return view;
}

/** What a task view says: the state, and the reply or the error the peer gave, checked by the guard. */
async function resultOf(link: PeerLink, view: TaskView): Promise<A2aSendResult> {
  const state = view.status.state;
  const base: A2aSendResult = { taskId: view.id, contextId: view.contextId, state };
  if (state === 'failed') return { ...base, error: await link.screened(view.error ?? 'the peer failed the task') };
  // Under the guard a reply comes only sealed, so a completed task without a sealed reply is refused.
  if (link.guard && state === 'completed' && view.sealed === undefined) {
    throw new Error(`peer ${link.peer.name} sent no sealed reply`);
  }
  if (view.reply === undefined && view.sealed === undefined) return base;
  return { ...base, reply: await replyOf(link, link.peer, view) };
}

export async function sendA2aMessage(options: A2aSendOptions): Promise<A2aSendResult> {
  if (options.contextId !== undefined && !isUuid(options.contextId)) throw new Error('contextId must be a UUID');
  const link = linkTo(options);
  const { identity, peer, guard } = link;
  const key = options.idempotencyKey;
  const message = {
    // Scoped to this sender: the peer keeps one owner per message id, so the same key from two senders is two messages.
    messageId: key === undefined ? (options.messageId ?? randomUUID()) : sha256Hex(JSON.stringify([identity.name, key])),
    ...(options.contextId !== undefined ? { contextId: options.contextId } : {}),
  };
  let params: Record<string, unknown>;
  if (guard) {
    if (!peer.channelKey) throw new PeerNotApprovedError();
    const verdict = await checkMessage(options.text, options.env);
    if (!verdict.ok) throw new BlockedByGuardError(`blocked-by-guard: ${verdict.reason}`);
    params = { message, sealed: seal(options.text, peer.channelKey) };
  } else {
    params = { message: { ...message, parts: [{ kind: 'text', text: options.text }] } };
  }

  if (key !== undefined) return sendRecorded(link, key, params, options.text, options.contextId);
  const view = await link.call(rpcMethods({}).send, params);
  return resultOf(link, await untilSettled(link, view));
}

/** Records the peer's task id and state under the key, so a replay and the status read find the task. */
function recordTask(link: PeerLink, key: string, bindingSha256: string | undefined, view: TaskView): void {
  const receipt: EffectReceipt = {
    decision: 'accepted',
    receipt_id: view.id,
    projection: { a2a_state: view.status.state },
    source: 'provider',
  };
  transitionEffect({ stateDir: link.stateDir, scope: `a2a-${link.peer.name}`, key, bindingSha256, to: 'accepted', receipt });
}

async function sendRecorded(
  link: PeerLink,
  key: string,
  params: Record<string, unknown>,
  text: string,
  contextId: string | undefined,
): Promise<A2aSendResult> {
  const { stateDir, peer } = link;
  const scope = `a2a-${peer.name}`;
  const bindingSha256 = sha256Hex(JSON.stringify([peer.name, text, contextId ?? null]));
  const begun = beginEffect({ stateDir, scope, key, bindingSha256 });
  if (begun.status === 'binding_conflict') throw new IdempotencyConflictError();
  let view: TaskView;
  if (begun.record.receipt?.receipt_id) {
    view = await link.call(rpcMethods({}).get, { id: begun.record.receipt.receipt_id });
  } else {
    if (begun.record.state === 'rejected') throw new Error(`peer ${peer.name} refused the earlier send under this key`);
    if (begun.status === 'existing') throw new OutcomeUnknownError();
    transitionEffect({ stateDir, scope, key, bindingSha256, to: 'dispatched' });
    try {
      view = await link.call(rpcMethods({}).send, params, 1);
    } catch (error) {
      if (!(error instanceof PeerTextError && error.refused)) {
        transitionEffect({ stateDir, scope, key, bindingSha256, to: 'outcome_unknown' });
        throw new OutcomeUnknownError();
      }
      transitionEffect({
        stateDir,
        scope,
        key,
        bindingSha256,
        to: 'rejected',
        receipt: { decision: 'rejected', receipt_id: null, projection: null, source: 'provider' },
      });
      throw error;
    }
  }
  recordTask(link, key, bindingSha256, view);
  const settled = await untilSettled(link, view);
  recordTask(link, key, bindingSha256, settled);
  return resultOf(link, settled);
}

/** The task id stored under a key, or what the journal says when there is none. Writes nothing. */
function storedTaskId(stateDir: string, peer: string, key: string): { kind: 'task'; taskId: string } | StoredPeerTask {
  const record = readEffectRecord(stateDir, `a2a-${peer}`, key);
  if (!record) return { kind: 'not_found' };
  if (record.state === 'rejected') return { kind: 'refused' };
  const taskId = record.receipt?.receipt_id;
  return taskId ? { kind: 'task', taskId } : { kind: 'outcome_unknown' };
}

async function readStored(link: PeerLink, key: string, taskId: string): Promise<StoredPeerTask> {
  const view = await link.call(rpcMethods({}).get, { id: taskId });
  recordTask(link, key, undefined, view);
  return { kind: 'task', ...(await resultOf(link, view)) };
}

/** The task a key was sent as, read from the peer. Nothing is sent; the record only gains the state the peer reports. */
export async function readA2aTask(options: { stateDir: string; peer: string; idempotencyKey: string; env: NodeJS.ProcessEnv }): Promise<StoredPeerTask> {
  const link = linkTo(options);
  const stored = storedTaskId(options.stateDir, link.peer.name, options.idempotencyKey);
  if (stored.kind !== 'task') return stored;
  return readStored(link, options.idempotencyKey, stored.taskId);
}

/**
 * Ask the peer to cancel the task of a key. The cancel answer is not the confirmation: the state reported is the one read
 * after the cancel, so only a read that shows canceled is reported as canceled. When the cancel or its read fails, the
 * outcome is unknown and the task id is returned with it.
 */
export async function cancelA2aTask(options: { stateDir: string; peer: string; idempotencyKey: string; env: NodeJS.ProcessEnv }): Promise<StoredPeerTask> {
  const link = linkTo(options);
  const stored = storedTaskId(options.stateDir, link.peer.name, options.idempotencyKey);
  if (stored.kind !== 'task') return stored;
  try {
    await link.call(rpcMethods({}).cancel, { id: stored.taskId }, 1).catch((error: unknown) => {
      // A refused cancel is not an unknown outcome: the read below says what state the task is in.
      if (!(error instanceof PeerTextError && error.refused)) throw error;
    });
    return await readStored(link, options.idempotencyKey, stored.taskId);
  } catch {
    return { kind: 'cancel_unknown', taskId: stored.taskId };
  }
}
