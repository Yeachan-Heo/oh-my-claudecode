/**
 * Delivery of one message to a remote A2A agent, with an idempotency key.
 *
 * The send is recorded in the effect journal before the request leaves (scope `a2a-<agent>-<card url hash>`, key =
 * the caller's idempotency key). A replay with the same key never starts a second task: it reads the stored task with the get
 * method, or resends the same messageId only when the card declares that the agent deduplicates by messageId. A
 * timeout or a lost answer is outcome_unknown, and nothing is resent blindly. A 401 or 403 that the retry cannot renew the
 * credential for is login_error; the first send, if this call made it, is rejected. The journal keeps hashes only.
 *
 * Design source: qwen-code (Apache-2.0), agent service collaboration notes of 2026-09-09: accept record before the
 * send, timeout as unknown outcome, no blind retry, remote completion kept apart from local completion.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beginEffect, readEffectRecord, sha256Hex, transitionEffect } from '../features/effect-journal/journal.js';
import type { EffectState } from '../features/effect-journal/types.js';
import { buildAuthHeaders } from './auth.js';
import { A2aLoginError, A2aRefusal, fetchAgentCard, fetchWithAuthRetry, isAllowedEndpoint } from './card.js';
import type { A2aAgentEntry } from './registry.js';
import { a2aVersionHeader, rpcMethods, type RpcMethods } from './rpc.js';

export type DeliverStatus =
  | 'accepted'
  | 'queued'
  | 'running'
  | 'input_required'
  | 'result_ready'
  | 'unclosed'
  | 'failed'
  | 'canceled'
  | 'outcome_unknown'
  | 'idempotency_conflict'
  | 'a2a_url_not_https'
  | 'cross_origin_redirect'
  | 'login_error';

export interface DeliverInput {
  agent: A2aAgentEntry;
  message: string;
  idempotencyKey: string;
  contextId?: string;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
}

export interface DeliverResult {
  status: DeliverStatus;
  taskId?: string;
}

/** Status of a key that was never recorded: nothing was sent under it. */
export interface StoredDeliveryResult {
  status: DeliverStatus | 'not_found';
  taskId?: string;
}

export interface StoredDeliveryInput {
  agent: A2aAgentEntry;
  idempotencyKey: string;
  stateDir: string;
  env?: NodeJS.ProcessEnv;
}

interface RpcEnvelope {
  result?: unknown;
  error?: unknown;
}

interface RemoteTask {
  id: string;
  state: string;
  artifactCount: number;
}

interface Delivery {
  agent: A2aAgentEntry;
  endpoint: string;
  methods: RpcMethods;
  /** The A2A-Version header of every request under this record; undefined for a pre-1.0 card. */
  a2aVersion: string | undefined;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  scope: string;
  key: string;
  bindingSha256?: string;
}

/** Remote task states, both the pre-1.0 names and the 1.0 enum names. `completed` is decided by its artifacts. */
const REMOTE_STATUS = new Map<string, DeliverStatus>([
  ['submitted', 'accepted'],
  ['TASK_STATE_SUBMITTED', 'accepted'],
  ['queued', 'queued'],
  ['working', 'running'],
  ['TASK_STATE_WORKING', 'running'],
  ['input-required', 'input_required'],
  ['TASK_STATE_INPUT_REQUIRED', 'input_required'],
  ['auth-required', 'input_required'],
  ['TASK_STATE_AUTH_REQUIRED', 'input_required'],
  ['failed', 'failed'],
  ['TASK_STATE_FAILED', 'failed'],
  ['rejected', 'failed'],
  ['TASK_STATE_REJECTED', 'failed'],
  ['canceled', 'canceled'],
  ['cancelled', 'canceled'],
  ['TASK_STATE_CANCELED', 'canceled'],
]);

const COMPLETED_STATES = new Set(['completed', 'TASK_STATE_COMPLETED']);

/** A task id from a registry agent, in the accepted form of a peer's id: no remote text reaches the tool output through it. */
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

export async function deliverOnce(input: DeliverInput): Promise<DeliverResult> {
  const env = input.env ?? process.env;
  const target = await cardEndpoint(input.agent, env);
  if (!target) return { status: 'a2a_url_not_https' };

  // The card's methods come first: a card that cannot be read must leave no record behind.
  const { methods, a2aVersion } = target;
  const scope = scopeOf(input.agent, target.endpoint.href);
  const bindingSha256 = sha256Hex(JSON.stringify([input.agent.name, input.message, input.contextId ?? null]));
  const begun = beginEffect({ stateDir: input.stateDir, scope, key: input.idempotencyKey, bindingSha256 });
  if (begun.status === 'binding_conflict') return { status: 'idempotency_conflict' };
  if (begun.record.state === 'rejected') return { status: 'failed' };

  const delivery: Delivery = {
    agent: input.agent,
    endpoint: target.endpoint.href,
    methods,
    a2aVersion,
    env,
    stateDir: input.stateDir,
    scope,
    key: input.idempotencyKey,
    bindingSha256,
  };
  const storedTaskId = begun.record.receipt?.receipt_id;
  if (storedTaskId) return readStoredTask(delivery, storedTaskId);
  // A key that has left intent and may not be sent again answers from the record, before any credential is read.
  if (begun.record.state !== 'intent' && !declaresMessageIdIdempotency(target.card)) return { status: 'outcome_unknown' };
  // The credential is built before the claim and before any send. A failure here sends nothing and leaves the intent
  // record, so the same key sends once the credential works. It is then sent on the first attempt, so a successful send
  // builds it once.
  const auth = await buildAuthHeaders(input.agent, delivery.endpoint, env);
  // Scoped to this state dir: two instances that send one key send two messages.
  const messageId = sha256Hex(JSON.stringify([instanceId(input.stateDir), input.idempotencyKey]));
  if (begun.record.state === 'intent') {
    // Nothing has left for the remote agent under an intent record: it is written before the send. This call claims it,
    // and a call that loses the claim does not send.
    if (!claimIntent(delivery)) return { status: 'outcome_unknown' };
    return sendMessage(delivery, messageId, input.message, input.contextId, true, auth);
  }
  return sendMessage(delivery, messageId, input.message, input.contextId, false, auth);
}

/** The status of the task stored under a key, read from the remote agent. Never sends the message. */
export async function deliveryStatus(input: StoredDeliveryInput): Promise<StoredDeliveryResult> {
  const stored = await storedTask(input);
  if (stored.status !== 'stored') return stored;
  return readStoredTask(stored.delivery, stored.taskId);
}

/**
 * Ask the remote agent to cancel the stored task. The cancel answer is not the confirmation: the state reported is the
 * one read after the cancel, so only a read that shows canceled is reported as canceled.
 */
export async function cancelDelivery(input: StoredDeliveryInput): Promise<StoredDeliveryResult> {
  const stored = await storedTask(input);
  if (stored.status !== 'stored') return stored;
  try {
    await rpcCall(stored.delivery, stored.delivery.methods.cancel, { id: stored.taskId });
  } catch (error) {
    if (error instanceof A2aRefusal || error instanceof A2aLoginError) return { status: error.code, taskId: stored.taskId };
    return { status: 'outcome_unknown', taskId: stored.taskId };
  }
  return readStoredTask(stored.delivery, stored.taskId);
}

type StoredTask = { status: 'stored'; delivery: Delivery; taskId: string } | StoredDeliveryResult;

/** The task id recorded under a key, with the delivery to reach it. Nothing is sent and nothing is written here. */
async function storedTask(input: StoredDeliveryInput): Promise<StoredTask> {
  const env = input.env ?? process.env;
  const target = await cardEndpoint(input.agent, env);
  if (!target) return { status: 'a2a_url_not_https' };
  const scope = scopeOf(input.agent, target.endpoint.href);
  const record = readEffectRecord(input.stateDir, scope, input.idempotencyKey);
  if (!record) return { status: 'not_found' };
  if (record.state === 'rejected') return { status: 'failed' };
  // An intent record is written before the claim: nothing has been sent under it.
  if (record.state === 'intent') return { status: 'not_found' };
  const taskId = record.receipt?.receipt_id;
  if (!taskId) return { status: 'outcome_unknown' };
  const delivery: Delivery = {
    agent: input.agent,
    endpoint: target.endpoint.href,
    methods: target.methods,
    a2aVersion: target.a2aVersion,
    env,
    stateDir: input.stateDir,
    scope,
    key: input.idempotencyKey,
  };
  return { status: 'stored', delivery, taskId };
}

/**
 * The journal scope of a registry agent: its name and the address its card names. One name at two addresses is two
 * agents, so a key sent to one never reads or blocks the task of the other.
 */
export function scopeOf(agent: A2aAgentEntry, endpoint: string): string {
  return `a2a-${agent.name}-${sha256Hex(endpoint).slice(0, 16)}`;
}

/**
 * The random id of this state dir, made on first use and kept. A registry send puts it in its messageId, so two instances
 * that send one key send two messages, and a replay in one instance repeats its own messageId.
 */
function instanceId(stateDir: string): string {
  const file = join(stateDir, 'instance-id');
  if (!existsSync(file)) {
    mkdirSync(stateDir, { recursive: true });
    try {
      writeFileSync(file, `${randomUUID()}\n`, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      // Another call wrote the id first; its id is the one of this state dir.
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
  }
  return readFileSync(file, 'utf8').trim();
}

/**
 * The agent card, its endpoint, its RPC methods and its A2A-Version header; undefined when the endpoint is not an allowed
 * address. A card with no url names its address in supportedInterfaces (A2A 1.0), and the methods and the version follow
 * that interface's protocolVersion.
 */
async function cardEndpoint(
  agent: A2aAgentEntry,
  env: NodeJS.ProcessEnv,
): Promise<{ card: Record<string, unknown>; endpoint: URL; methods: RpcMethods; a2aVersion: string | undefined } | undefined> {
  const card = await fetchAgentCard(agent, env);
  if (!isRecord(card)) throw new Error(`agent card for "${agent.name}" is not a JSON object`);
  const iface = typeof card.url === 'string' ? undefined : jsonRpcInterface(card);
  const address = typeof card.url === 'string' ? card.url : iface?.url;
  if (typeof address !== 'string') throw new Error(`agent card for "${agent.name}" has no url`);
  const endpoint = new URL(address);
  if (!isAllowedEndpoint(endpoint)) return undefined;
  const protocol = iface ?? card;
  return { card, endpoint, methods: rpcMethods(protocol), a2aVersion: a2aVersionHeader(protocol) };
}

/** The first JSONRPC interface of a card that lists its addresses in supportedInterfaces (A2A 1.0). */
function jsonRpcInterface(card: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Array.isArray(card.supportedInterfaces)) return undefined;
  return card.supportedInterfaces.find(
    (item): item is Record<string, unknown> => isRecord(item) && item.protocolBinding === 'JSONRPC' && typeof item.url === 'string',
  );
}

/**
 * One send. `fresh` is true when this call holds the record in intent, so no earlier call has dispatched the key; only a
 * fresh send may settle the key as rejected. `auth` is the credential built for this send, sent on its first attempt.
 */
async function sendMessage(
  delivery: Delivery,
  messageId: string,
  text: string,
  contextId: string | undefined,
  fresh: boolean,
  auth: Record<string, string>,
): Promise<DeliverResult> {
  let envelope: RpcEnvelope;
  try {
    envelope = await rpcCall(delivery, delivery.methods.send, messageParams(delivery.methods, text, messageId, contextId), auth);
  } catch (error) {
    if (error instanceof A2aRefusal) return { status: error.code };
    if (error instanceof A2aLoginError) {
      // The agent answered 401 or 403 to this send and no renewed credential could be built, so it took nothing. A replay
      // keeps the record as it is: the peer may have taken the earlier message.
      if (fresh) markRejected(delivery);
      return { status: error.code };
    }
    markOutcomeUnknown(delivery);
    return { status: 'outcome_unknown' };
  }
  if (envelope.error !== undefined) {
    // A replay keeps the outcome unknown: the peer may have taken the earlier message, and this error may be its answer to it.
    if (!fresh) return { status: 'outcome_unknown' };
    markRejected(delivery);
    return { status: 'failed' };
  }
  const task = taskOf(envelope.result);
  if (!task) {
    markOutcomeUnknown(delivery);
    return { status: 'outcome_unknown' };
  }
  return report(delivery, task);
}

async function readStoredTask(delivery: Delivery, taskId: string): Promise<DeliverResult> {
  let envelope: RpcEnvelope;
  try {
    envelope = await rpcCall(delivery, delivery.methods.get, { id: taskId });
  } catch (error) {
    if (error instanceof A2aRefusal || error instanceof A2aLoginError) return { status: error.code, taskId };
    return { status: 'outcome_unknown', taskId };
  }
  const task = taskOf(envelope.result);
  if (!task) return { status: 'outcome_unknown', taskId };
  return report(delivery, task);
}

/**
 * The remote agent took the message: settle the record as accepted with the task id, then return the status. A settled
 * record never changes, so later reads ask the remote agent for the state.
 */
function report(delivery: Delivery, task: RemoteTask): DeliverResult {
  const status = statusOf(task);
  transitionEffect({
    stateDir: delivery.stateDir,
    scope: delivery.scope,
    key: delivery.key,
    bindingSha256: delivery.bindingSha256,
    to: 'accepted',
    receipt: { decision: 'accepted', receipt_id: task.id, projection: { a2a_state: status }, source: 'provider' },
  });
  return { status, taskId: task.id };
}

function statusOf(task: RemoteTask): DeliverStatus {
  if (COMPLETED_STATES.has(task.state)) return task.artifactCount > 0 ? 'result_ready' : 'unclosed';
  return REMOTE_STATUS.get(task.state) ?? 'outcome_unknown';
}

/**
 * Moves an intent record to dispatched under the record lock, before the send. False when the record has already left
 * intent: another call holds the claim, so this call must not send.
 */
function claimIntent(delivery: Delivery): boolean {
  try {
    return transitionEffect({
      stateDir: delivery.stateDir,
      scope: delivery.scope,
      key: delivery.key,
      bindingSha256: delivery.bindingSha256,
      to: 'dispatched',
    }).changed;
  } catch (error) {
    if (readEffectRecord(delivery.stateDir, delivery.scope, delivery.key)?.state === 'intent') throw error;
    return false;
  }
}

function markOutcomeUnknown(delivery: Delivery): void {
  advance(delivery, 'dispatched', 'outcome_unknown');
}

/** The remote agent refused the message: the record this call dispatched is settled as rejected. */
function markRejected(delivery: Delivery): void {
  transitionEffect({
    stateDir: delivery.stateDir,
    scope: delivery.scope,
    key: delivery.key,
    bindingSha256: delivery.bindingSha256,
    to: 'rejected',
    receipt: { decision: 'rejected', receipt_id: null, projection: null, source: 'provider' },
  });
}

/**
 * Move a record from `from` to `to`. A record that is no longer in `from` keeps its state: a resend of a key that was
 * already dispatched or unknown, or a concurrent call that moved it first.
 */
function advance(delivery: Delivery, from: EffectState, to: EffectState): void {
  try {
    transitionEffect({
      stateDir: delivery.stateDir,
      scope: delivery.scope,
      key: delivery.key,
      bindingSha256: delivery.bindingSha256,
      to,
    });
  } catch (error) {
    if (readEffectRecord(delivery.stateDir, delivery.scope, delivery.key)?.state === from) throw error;
  }
}

/**
 * One JSON-RPC call through the authenticated send. `prebuiltAuth` is the credential built for this call, if any. Throws on
 * transport errors and non-2xx answers.
 */
async function rpcCall(
  delivery: Delivery,
  method: string,
  params: Record<string, unknown>,
  prebuiltAuth?: Record<string, string>,
): Promise<RpcEnvelope> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (delivery.a2aVersion !== undefined) headers['A2A-Version'] = delivery.a2aVersion;
  const response = await fetchWithAuthRetry(
    delivery.agent,
    delivery.endpoint,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    },
    delivery.env,
    true,
    prebuiltAuth,
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`remote agent "${delivery.agent.name}" returned HTTP ${response.status}`);
  }
  return (await response.json()) as RpcEnvelope;
}

/** Message parameters for the protocol version the card names (chosen by the send method). */
function messageParams(
  methods: RpcMethods,
  text: string,
  messageId: string,
  contextId: string | undefined,
): Record<string, unknown> {
  const legacy = methods.send === 'message/send';
  const message: Record<string, unknown> = {
    messageId,
    role: legacy ? 'user' : 'ROLE_USER',
    parts: [legacy ? { kind: 'text', text } : { text }],
  };
  if (legacy) message.kind = 'message';
  if (contextId !== undefined) message.contextId = contextId;
  return { message };
}

function declaresMessageIdIdempotency(card: Record<string, unknown>): boolean {
  return isRecord(card.capabilities) && card.capabilities.idempotentMessageId === true;
}

function taskOf(result: unknown): RemoteTask | undefined {
  // A 1.0 SendMessage answer carries the task under `task`; a pre-1.0 answer, and GetTask, carry the task itself.
  const task = isRecord(result) && isRecord(result.task) ? result.task : result;
  if (!isRecord(task) || typeof task.id !== 'string' || !TASK_ID.test(task.id)) return undefined;
  if (!isRecord(task.status) || typeof task.status.state !== 'string') return undefined;
  const artifactCount = Array.isArray(task.artifacts) ? task.artifacts.length : 0;
  return { id: task.id, state: task.status.state, artifactCount };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
