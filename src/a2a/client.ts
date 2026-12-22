/**
 * Sending side of A2A: one message to an accepted peer, signed with this instance's identity. With OMC_A2A_GUARD=1 the text
 * goes through the guard before it leaves, and it travels as a sealed envelope both ways. The request goes to the peer's
 * address from the trust file; no other address is ever used.
 *
 * With an idempotency key the send is recorded in the effect journal (scope `a2a-<peer>`). The guard runs before the record
 * is written, so a message the guard blocks leaves no record. A replay under the same key reads the stored task and sends
 * nothing. A send with no recorded task is not sent again: its outcome is unknown.
 */

import { randomUUID } from 'node:crypto';
import { beginEffect, readEffectRecord, sha256Hex, transitionEffect } from '../features/effect-journal/journal.js';
import type { EffectReceipt } from '../features/effect-journal/types.js';
import { open, readChannel, seal } from './channel.js';
import { checkMessage, guardEnabled } from './guard.js';
import { rpcMethods } from './rpc.js';
import { A2A_PATH, signRequest } from './request-sig.js';
import type { A2aTaskState } from './tasks.js';
import { cardOf, readIdentity, readTrust, type Identity, type TrustedPeer } from './trust.js';

const REQUEST_TIMEOUT_MS = 120_000;

/** The task states a peer can report, as this instance's server reports them. Any other state reads as `unknown`. */
const PEER_TASK_STATES: ReadonlySet<string> = new Set<A2aTaskState>(['submitted', 'working', 'input-required', 'completed', 'canceled', 'failed']);

/** A task id from a peer: a short run of plain characters, so no text from the peer reaches the tool output through it. */
const PEER_TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class PeerNotApprovedError extends Error {
  constructor() {
    super('peer-not-approved');
  }
}

export class BlockedByGuardError extends Error {}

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
  idempotencyKey?: string;
  env: NodeJS.ProcessEnv;
}

export interface A2aSendResult {
  taskId: string;
  contextId: string;
  state: string;
  reply: string;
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

interface RpcResult {
  id: string;
  contextId: string;
  status: { state: string };
  reply?: string;
  sealed?: unknown;
}

interface RpcResponse {
  result?: RpcResult;
  error?: { message: string };
}

/** The peer's answer to a call: its result, or the refusal it gave. A transport failure throws instead. */
type PeerAnswer = { ok: true; result: RpcResult } | { ok: false; refusal: string };

/**
 * Asks the instance at `address` to accept this one: a signed knock carrying this instance's card. The peer keeps it as pending
 * until its owner accepts it; a known instance gets its current status back.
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
      'x-a2a-peer': identity.name,
      'x-a2a-sig': signRequest(identity.privateKey, A2A_PATH, body),
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = (await response.json()) as RpcResponse & { result?: { status?: string } };
  if (!response.ok || json.error || typeof json.result?.status !== 'string') {
    throw new Error(`the knock was refused: ${json.error?.message ?? `HTTP ${response.status}`}`);
  }
  return json.result.status;
}

/** Whether `name` is an accepted peer of this state dir, so the trust path can reach it. */
export function isAcceptedPeer(stateDir: string, name: string): boolean {
  return readTrust(stateDir).peers.some((entry) => entry.name === name && entry.status === 'accepted');
}

export async function sendA2aMessage(options: A2aSendOptions): Promise<A2aSendResult> {
  const identity = identityOf(options.stateDir);
  const peer = acceptedPeer(options.stateDir, options.peer);
  const guard = guardEnabled(options.env);
  if (guard && !peer.channelKey) throw new PeerNotApprovedError();
  if (guard) {
    const verdict = await checkMessage(options.text, options.env);
    if (!verdict.ok) throw new BlockedByGuardError(`blocked-by-guard: ${verdict.reason}`);
  }
  // Scoped to this sender: the peer keeps one owner per message id, so the same key from two senders is two messages.
  const messageId =
    options.idempotencyKey === undefined ? randomUUID() : sha256Hex(JSON.stringify([identity.name, options.idempotencyKey]));
  const contextId = options.contextId;
  const ctx = { stateDir: options.stateDir, identity, peer, guard, env: options.env };
  if (options.idempotencyKey === undefined) {
    const answer = await peerCall(ctx, rpcMethods({}).send, messageParams(ctx, options.text, messageId, contextId));
    if (!answer.ok) throw new Error(`peer ${peer.name} refused the message: ${answer.refusal}`);
    return resultOf(ctx, answer.result);
  }
  return sendRecorded(ctx, options.text, contextId, options.idempotencyKey, messageId);
}

/** The task a key was sent as, read from the peer. Nothing is sent; the record only gains the state the peer reports. */
export async function readA2aTask(options: { stateDir: string; peer: string; idempotencyKey: string; env: NodeJS.ProcessEnv }): Promise<StoredPeerTask> {
  const identity = identityOf(options.stateDir);
  const peer = acceptedPeer(options.stateDir, options.peer);
  const stored = storedTaskId(options.stateDir, peer.name, options.idempotencyKey);
  if (stored.kind !== 'task') return stored;
  const ctx = { stateDir: options.stateDir, identity, peer, guard: guardEnabled(options.env), env: options.env };
  return readStored(ctx, options.idempotencyKey, stored.taskId);
}

/**
 * Ask the peer to cancel the task of a key. The cancel answer is not the confirmation: the state reported is the one read
 * after the cancel, so only a read that shows canceled is reported as canceled. When the cancel or its read fails, the
 * outcome is unknown and the task id is returned with it.
 */
export async function cancelA2aTask(options: { stateDir: string; peer: string; idempotencyKey: string; env: NodeJS.ProcessEnv }): Promise<StoredPeerTask> {
  const identity = identityOf(options.stateDir);
  const peer = acceptedPeer(options.stateDir, options.peer);
  const stored = storedTaskId(options.stateDir, peer.name, options.idempotencyKey);
  if (stored.kind !== 'task') return stored;
  const ctx = { stateDir: options.stateDir, identity, peer, guard: guardEnabled(options.env), env: options.env };
  try {
    await peerCall(ctx, rpcMethods({}).cancel, { id: stored.taskId });
    return await readStored(ctx, options.idempotencyKey, stored.taskId);
  } catch {
    return { kind: 'cancel_unknown', taskId: stored.taskId };
  }
}

interface PeerContext {
  stateDir: string;
  identity: Identity;
  peer: TrustedPeer;
  guard: boolean;
  env: NodeJS.ProcessEnv;
}

function identityOf(stateDir: string): Identity {
  const identity = readIdentity(stateDir);
  if (!identity) throw new Error('no identity in this state dir; run omc a2a id first');
  return identity;
}

function acceptedPeer(stateDir: string, name: string): TrustedPeer {
  const peer = readTrust(stateDir).peers.find((entry) => entry.name === name && entry.status === 'accepted');
  if (!peer) throw new PeerNotApprovedError();
  if (!peer.address) throw new Error(`peer ${peer.name} has no address`);
  return peer;
}

function messageParams(ctx: PeerContext, text: string, messageId: string, contextId: string | undefined): Record<string, unknown> {
  const message = { messageId, ...(contextId !== undefined ? { contextId } : {}) };
  if (!ctx.guard) return { message: { ...message, parts: [{ kind: 'text', text }] } };
  if (!ctx.peer.channelKey) throw new PeerNotApprovedError();
  return { message, sealed: seal(text, ctx.peer.channelKey) };
}

/**
 * One signed JSON-RPC call to the peer. A 403, or a 2xx with a JSON-RPC error, is a refusal and is returned. Any other answer,
 * a transport failure and a body that is not JSON throw: the outcome of the call is then unknown.
 */
async function peerCall(ctx: PeerContext, method: string, params: Record<string, unknown>): Promise<PeerAnswer> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  if (!ctx.peer.address) throw new Error(`peer ${ctx.peer.name} has no address`);
  const response = await fetch(`${ctx.peer.address.replace(/\/$/, '')}${A2A_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-a2a-peer': ctx.identity.name,
      'x-a2a-sig': signRequest(ctx.identity.privateKey, A2A_PATH, body),
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 403) {
    await response.body?.cancel();
    return { ok: false, refusal: 'HTTP 403' };
  }
  const json = (await response.json()) as RpcResponse;
  if (response.ok && json.error) return { ok: false, refusal: json.error.message };
  if (!response.ok || !json.result) throw new Error(`peer ${ctx.peer.name} answered HTTP ${response.status} without a result`);
  return { ok: true, result: checkedResult(ctx, json.result) };
}

/** The peer's task as this instance accepts it: a task id in the accepted form, and a state from the peer's list. */
function checkedResult(ctx: PeerContext, result: RpcResult): RpcResult {
  if (typeof result.id !== 'string' || !PEER_TASK_ID.test(result.id)) {
    throw new Error(`peer ${ctx.peer.name} answered with a task id outside the accepted form`);
  }
  const state = PEER_TASK_STATES.has(result.status?.state) ? result.status.state : 'unknown';
  return { ...result, status: { state } };
}

/**
 * The reply of a peer's task. Under the guard a reply comes only sealed: a plain reply is refused, and so is a completed task
 * without a sealed reply. A task with no reply yet, or one held for its owner, returns its state with an empty reply.
 */
function resultOf(ctx: PeerContext, result: RpcResult): A2aSendResult {
  const state = result.status.state;
  if (!ctx.guard) return { taskId: result.id, contextId: result.contextId, state, reply: result.reply ?? '' };
  if (result.reply !== undefined) throw new Error(`peer ${ctx.peer.name} sent a plain reply on the protected channel`);
  let reply = '';
  if (typeof result.sealed === 'object' && result.sealed !== null) {
    const keys = readChannel(ctx.stateDir);
    if (!keys) throw new Error('the protected channel has no keys: run omc a2a id with OMC_A2A_GUARD=1 first');
    reply = open(result.sealed as Parameters<typeof open>[0], keys.privateKey);
  } else if (state === 'completed') {
    throw new Error(`peer ${ctx.peer.name} completed the task without a sealed reply`);
  }
  return { taskId: result.id, contextId: result.contextId, state, reply };
}

/** Records the peer's task id and state under the key, so a replay and the status read find the task. */
function recordTask(ctx: PeerContext, scope: string, key: string, bindingSha256: string | undefined, result: RpcResult): void {
  const receipt: EffectReceipt = {
    decision: 'accepted',
    receipt_id: result.id,
    projection: { a2a_state: result.status.state },
    source: 'provider',
  };
  transitionEffect({ stateDir: ctx.stateDir, scope, key, bindingSha256, to: 'accepted', receipt });
}

async function sendRecorded(ctx: PeerContext, text: string, contextId: string | undefined, key: string, messageId: string): Promise<A2aSendResult> {
  const scope = `a2a-${ctx.peer.name}`;
  const bindingSha256 = sha256Hex(JSON.stringify([ctx.peer.name, text, contextId ?? null]));
  const begun = beginEffect({ stateDir: ctx.stateDir, scope, key, bindingSha256 });
  if (begun.status === 'binding_conflict') throw new IdempotencyConflictError();
  if (begun.record.receipt?.receipt_id) {
    const answer = await peerCall(ctx, rpcMethods({}).get, { id: begun.record.receipt.receipt_id });
    if (!answer.ok) throw new Error(`peer ${ctx.peer.name} refused the read: ${answer.refusal}`);
    recordTask(ctx, scope, key, bindingSha256, answer.result);
    return resultOf(ctx, answer.result);
  }
  if (begun.record.state === 'rejected') throw new Error(`peer ${ctx.peer.name} refused the earlier send under this key`);
  if (begun.status === 'existing') throw new OutcomeUnknownError();

  transitionEffect({ stateDir: ctx.stateDir, scope, key, bindingSha256, to: 'dispatched' });
  let answer: PeerAnswer;
  try {
    answer = await peerCall(ctx, rpcMethods({}).send, messageParams(ctx, text, messageId, contextId));
  } catch {
    transitionEffect({ stateDir: ctx.stateDir, scope, key, bindingSha256, to: 'outcome_unknown' });
    throw new OutcomeUnknownError();
  }
  if (!answer.ok) {
    transitionEffect({
      stateDir: ctx.stateDir,
      scope,
      key,
      bindingSha256,
      to: 'rejected',
      receipt: { decision: 'rejected', receipt_id: null, projection: null, source: 'provider' },
    });
    throw new Error(`peer ${ctx.peer.name} refused the message: ${answer.refusal}`);
  }
  recordTask(ctx, scope, key, bindingSha256, answer.result);
  return resultOf(ctx, answer.result);
}

/** The task id stored under a key, or what the journal says when there is none. Writes nothing. */
function storedTaskId(stateDir: string, peer: string, key: string): { kind: 'task'; taskId: string } | StoredPeerTask {
  const record = readEffectRecord(stateDir, `a2a-${peer}`, key);
  if (!record) return { kind: 'not_found' };
  if (record.state === 'rejected') return { kind: 'refused' };
  const taskId = record.receipt?.receipt_id;
  return taskId ? { kind: 'task', taskId } : { kind: 'outcome_unknown' };
}

async function readStored(ctx: PeerContext, key: string, taskId: string): Promise<StoredPeerTask> {
  const answer = await peerCall(ctx, rpcMethods({}).get, { id: taskId });
  if (!answer.ok) throw new Error(`peer ${ctx.peer.name} refused the read: ${answer.refusal}`);
  recordTask(ctx, `a2a-${ctx.peer.name}`, key, undefined, answer.result);
  return { kind: 'task', ...resultOf(ctx, answer.result) };
}
