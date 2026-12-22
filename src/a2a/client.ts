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
 */

import { randomUUID } from 'node:crypto';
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
  ) {
    super(`peer ${peer} refused the message`);
  }
}

/** A knock that the peer refused. The refusal stands for this card, so the caller stops knocking. */
export class KnockRefusedError extends Error {}

export interface A2aSendOptions {
  stateDir: string;
  peer: string;
  text: string;
  contextId?: string;
  messageId?: string;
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
 * A2A state. The messages name the field and never its value.
 */
function checkedView(peer: string, view: TaskView): TaskView {
  if (!isUuid(view.id)) throw new Error(`peer ${peer} sent a task id that is not a UUID`);
  if (!isUuid(view.contextId)) throw new Error(`peer ${peer} sent a contextId that is not a UUID`);
  const state: unknown = (view as { status?: { state?: unknown } }).status?.state;
  if (typeof state !== 'string' || !A2A_STATES.includes(state)) {
    throw new Error(`peer ${peer} sent a task state that is not an A2A state`);
  }
  return view;
}

/** One signed JSON-RPC call to the peer. The reply must carry the peer's signature over this request. */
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
    throw new PeerTextError(peer.name, detail);
  }
  return checkedView(peer.name, json.result);
}

/** Repeats a call that failed in transit. A refusal from the peer is final and is not repeated. */
async function callWithRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (error instanceof PeerTextError || attempt >= ATTEMPTS) throw error;
    }
  }
}

/** The reply of a task that carries one: opened and checked by the guard when it is on. */
async function replyOf(options: A2aSendOptions, peer: TrustedPeer, view: TaskView): Promise<string> {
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

export async function sendA2aMessage(options: A2aSendOptions): Promise<A2aSendResult> {
  if (options.contextId !== undefined && !isUuid(options.contextId)) throw new Error('contextId must be a UUID');
  const identity = readIdentity(options.stateDir);
  if (!identity) throw new Error('no identity in this state dir; run omc a2a id first');
  const peer = readTrust(options.stateDir).peers.find((entry) => entry.name === options.peer && entry.status === 'accepted');
  if (!peer) throw new PeerNotApprovedError();
  if (!peer.address) throw new Error(`peer ${peer.name} has no address`);
  const address = peer.address.replace(/\/$/, '');

  const guard = guardEnabled(options.env);
  /** With the guard on, peer text that the guard does not pass shows only the reason. */
  const screened = async (text: string): Promise<string> => {
    if (!guard) return text;
    const verdict = await checkMessage(text, options.env);
    return verdict.ok ? text : `withheld (${verdict.reason})`;
  };
  /** One signed call to the peer; a refusal the peer wrote is screened before it leaves this function. */
  const call = (method: string, params: Record<string, unknown>): Promise<TaskView> =>
    callWithRetry(() => rpcCall(peer, identity, address, method, params)).catch(async (error: unknown) => {
      if (error instanceof PeerTextError) throw new PeerTextError(peer.name, await screened(error.detail));
      throw error;
    });

  const message = {
    messageId: options.messageId ?? randomUUID(),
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

  const sendMethod = rpcMethods({}).send;
  let view = await call(sendMethod, params);
  const taskId = view.id;
  const deadline = Date.now() + TASK_WAIT_MS;
  while (view.status.state === 'working' && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    view = await call('GetTask', { id: taskId });
  }

  const state = view.status.state;
  const base: A2aSendResult = { taskId, contextId: view.contextId, state };
  if (state === 'failed') return { ...base, error: await screened(view.error ?? 'the peer failed the task') };
  if (view.reply === undefined && view.sealed === undefined) return base;
  return { ...base, reply: await replyOf(options, peer, view) };
}
