/**
 * Sending side of A2A: one message to an accepted peer, signed with this instance's identity. With OMC_A2A_GUARD=1 the text
 * goes through the guard before it leaves, and it travels as a sealed envelope both ways. The request goes to the peer's
 * address from the trust file; no other address is ever used.
 */

import { randomUUID } from 'node:crypto';
import { open, readChannel, seal } from './channel.js';
import { checkMessage, guardEnabled } from './guard.js';
import { rpcMethods } from './rpc.js';
import { A2A_PATH, signRequest } from './request-sig.js';
import { cardOf, readIdentity, readTrust } from './trust.js';

const REQUEST_TIMEOUT_MS = 120_000;

export class PeerNotApprovedError extends Error {
  constructor() {
    super('peer-not-approved');
  }
}

export class BlockedByGuardError extends Error {}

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
  state: string;
  reply: string;
}

interface RpcResponse {
  result?: { id: string; contextId: string; status: { state: string }; reply?: string; sealed?: unknown };
  error?: { message: string };
}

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

export async function sendA2aMessage(options: A2aSendOptions): Promise<A2aSendResult> {
  const identity = readIdentity(options.stateDir);
  if (!identity) throw new Error('no identity in this state dir; run omc a2a id first');
  const peer = readTrust(options.stateDir).peers.find((entry) => entry.name === options.peer && entry.status === 'accepted');
  if (!peer) throw new PeerNotApprovedError();
  if (!peer.address) throw new Error(`peer ${peer.name} has no address`);

  const guard = guardEnabled(options.env);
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

  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: rpcMethods({}).send, params });
  const response = await fetch(`${peer.address.replace(/\/$/, '')}${A2A_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-a2a-peer': identity.name,
      'x-a2a-sig': signRequest(identity.privateKey, A2A_PATH, body),
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const json = (await response.json()) as RpcResponse;
  if (!response.ok || json.error || !json.result) {
    throw new Error(`peer ${peer.name} refused the message: ${json.error?.message ?? `HTTP ${response.status}`}`);
  }
  const result = json.result;
  let reply = result.reply ?? '';
  if (guard) {
    const keys = readChannel(options.stateDir);
    if (!keys || typeof result.sealed !== 'object' || result.sealed === null) {
      throw new Error(`peer ${peer.name} sent no sealed reply`);
    }
    reply = open(result.sealed as Parameters<typeof open>[0], keys.privateKey);
  }
  return { taskId: result.id, contextId: result.contextId, state: result.status.state, reply };
}
