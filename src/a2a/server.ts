/**
 * `omc a2a serve`: the A2A server. It answers the JSON-RPC methods SendMessage, GetTask and CancelTask (and the pre-1.0 names
 * message/send, tasks/get and tasks/cancel) at A2A_PATH. A caller is a peer accepted in trust.json and signs each request
 * with its identity key (request-sig.ts). The core that answers a message is passed in: the CLI passes `claude -p`.
 *
 * With OMC_A2A_GUARD=1 the protected channel is on: the message and the reply travel as sealed envelopes (channel.ts), and the
 * guard (guard.ts) checks each message in both directions. An incoming message the guard does not pass is held for the owner
 * (input-required, no run); a reply the guard does not pass is withheld.
 *
 * The server binds to loopback only. Switch: OMC_A2A=1.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { A2A_SWITCH_MESSAGE, a2aSwitchOn } from './commands.js';
import { open as openEnvelope, readChannel, seal, type Envelope } from './channel.js';
import { checkMessage, guardEnabled } from './guard.js';
import { A2A_PATH, verifyRequest } from './request-sig.js';
import { ContextOwnershipError, MessageOwnershipError, TaskStore, toA2ATaskState, type TaskRecord } from './tasks.js';
import { parseCard, readTrust, writeTrust, type PeerCard, type TrustedPeer } from './trust.js';

export interface A2aCoreInput {
  text: string;
  contextId: string;
  peer: string;
}

/** Answers one message. `inputRequired` means the core needs an owner decision before it goes on. */
export type A2aCore = (input: A2aCoreInput) => Promise<{ text: string; inputRequired?: boolean }>;

export interface A2aServerOptions {
  stateDir: string;
  core: A2aCore;
  env: NodeJS.ProcessEnv;
  port?: number;
  host?: string;
}

export interface A2aRequest {
  path: string;
  headers: Record<string, string | undefined>;
  body: string;
}

export interface A2aHttpReply {
  status: number;
  body: unknown;
}

const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const ERR_PARSE = -32700;
const ERR_METHOD = -32601;
const ERR_PARAMS = -32602;
const ERR_INTERNAL = -32603;
const ERR_TASK = -32001;

function rpcError(id: unknown, code: number, message: string): A2aHttpReply {
  return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } } };
}

function rpcResult(id: unknown, result: unknown): A2aHttpReply {
  return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, result } };
}

function textOf(message: unknown): string {
  const parts = (message as { parts?: unknown } | undefined)?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .map((part) => (part && typeof part === 'object' && (part as { kind?: unknown }).kind === 'text' ? String((part as { text?: unknown }).text ?? '') : ''))
    .join('\n');
}

function findAcceptedPeer(stateDir: string, name: string | undefined): TrustedPeer | undefined {
  if (!name) return undefined;
  return readTrust(stateDir).peers.find((peer) => peer.name === name && peer.status === 'accepted');
}

/** Refuses a request unless the named peer is accepted and the signature checks with its key. */
function authenticate(stateDir: string, request: A2aRequest): TrustedPeer | undefined {
  const peer = findAcceptedPeer(stateDir, request.headers['x-a2a-peer']);
  const signature = request.headers['x-a2a-sig'];
  if (!peer || !signature) return undefined;
  return verifyRequest(peer.publicKey, request.path, request.body, signature) ? peer : undefined;
}

/**
 * A card that asks to become a peer: the caller signs the request with the key in the card, and the card is kept as a
 * pending peer until `peers accept`. A known peer gets its current status back and nothing changes.
 */
function knock(stateDir: string, request: A2aRequest, id: unknown, params: unknown): A2aHttpReply {
  let card: PeerCard;
  try {
    card = parseCard((params as { card?: unknown } | undefined)?.card);
  } catch (error) {
    return rpcError(id, ERR_PARAMS, error instanceof Error ? error.message : String(error));
  }
  if (request.headers['x-a2a-peer'] !== card.name) return rpcError(id, ERR_PARAMS, 'the header names another peer than the card');
  const signature = request.headers['x-a2a-sig'];
  if (!signature || !verifyRequest(card.publicKey, request.path, request.body, signature)) {
    return { status: 403, body: { error: 'peer-not-accepted' } };
  }
  const store = readTrust(stateDir);
  const known = store.peers.find((peer) => peer.name === card.name || peer.publicKey === card.publicKey);
  if (known) return rpcResult(id, { status: known.status });
  writeTrust(stateDir, { peers: [...store.peers, { ...card, status: 'pending' }] });
  return rpcResult(id, { status: 'pending' });
}

/** The handler of one request: pure, so the tests and the HTTP server share it. */
export function createA2aHandler(options: A2aServerOptions): (request: A2aRequest) => Promise<A2aHttpReply> {
  const tasks = new TaskStore(join(options.stateDir, 'tasks.json'));
  const guard = guardEnabled(options.env);
  const ownChannel = guard ? readChannel(options.stateDir) : undefined;
  if (guard && !ownChannel) {
    throw new Error('the protected channel has no keys: run omc a2a id with OMC_A2A_GUARD=1 first');
  }

  /** The A2A task object of a stored task for one peer; with the guard on, the reply is sealed to that peer's channel key. */
  function taskView(task: TaskRecord, peer: TrustedPeer): Record<string, unknown> {
    const reply: Record<string, unknown> = {};
    if (task.reply !== undefined) {
      if (!guard) reply.reply = task.reply;
      else if (peer.channelKey) reply.sealed = seal(task.reply, peer.channelKey);
    }
    return { id: task.taskId, contextId: task.contextId, status: { state: toA2ATaskState(task.state) }, ...reply };
  }

  /** The text of a new message: the plain text parts, or the opened envelope with the guard on. */
  function messageText(params: Record<string, unknown>): string | { error: string } {
    if (!guard) return textOf(params.message);
    if (!params.sealed || typeof params.sealed !== 'object') return { error: 'a protected message needs a sealed body' };
    try {
      return openEnvelope(params.sealed as Envelope, ownChannel!.privateKey);
    } catch {
      return { error: 'the sealed body does not open with this key' };
    }
  }

  async function sendMessage(peer: TrustedPeer, id: unknown, params: Record<string, unknown>): Promise<A2aHttpReply> {
    const message = params.message as { messageId?: unknown; contextId?: unknown } | undefined;
    if (typeof message?.messageId !== 'string' || message.messageId.length === 0) {
      return rpcError(id, ERR_PARAMS, 'message.messageId is required');
    }
    if (message.contextId !== undefined && typeof message.contextId !== 'string') {
      return rpcError(id, ERR_PARAMS, 'message.contextId must be a string');
    }
    if (guard && !peer.channelKey) return rpcError(id, ERR_PARAMS, 'the peer has no channel key');
    let opened: { task: TaskRecord; created: boolean };
    try {
      opened = tasks.open({
        peer: peer.name,
        messageId: message.messageId,
        ...(message.contextId !== undefined ? { contextId: message.contextId } : {}),
      });
    } catch (error) {
      if (error instanceof ContextOwnershipError || error instanceof MessageOwnershipError) {
        return rpcError(id, ERR_PARAMS, error.message);
      }
      throw error;
    }
    if (!opened.created) return rpcResult(id, taskView(opened.task, peer));

    const text = messageText(params);
    if (typeof text !== 'string') {
      tasks.update(opened.task.taskId, { state: 'failed' });
      return rpcError(id, ERR_PARAMS, text.error);
    }
    if (guard) {
      const incoming = await checkMessage(text, options.env);
      if (!incoming.ok) return rpcResult(id, taskView(tasks.update(opened.task.taskId, { state: 'held' }), peer));
    }

    tasks.update(opened.task.taskId, { state: 'running' });
    let answer: { text: string; inputRequired?: boolean };
    try {
      answer = await options.core({ text, contextId: opened.task.contextId, peer: peer.name });
    } catch {
      tasks.update(opened.task.taskId, { state: 'failed' });
      return rpcError(id, ERR_INTERNAL, 'the core failed to answer this message');
    }
    if (guard) {
      const outgoing = await checkMessage(answer.text, options.env);
      if (!outgoing.ok) {
        tasks.update(opened.task.taskId, { state: 'failed' });
        return rpcError(id, ERR_TASK, `blocked-by-guard: the reply was withheld (${outgoing.reason})`);
      }
    }
    const task = tasks.update(opened.task.taskId, answer.inputRequired
      ? { state: 'input-required', reply: answer.text }
      : { state: 'done', reply: answer.text });
    return rpcResult(id, taskView(task, peer));
  }

  function getTask(peer: TrustedPeer, id: unknown, params: Record<string, unknown>): A2aHttpReply {
    const task = typeof params.id === 'string' ? tasks.get(params.id) : undefined;
    if (!task || task.peer !== peer.name) return rpcError(id, ERR_TASK, 'no such task');
    return rpcResult(id, taskView(task, peer));
  }

  function cancelTask(peer: TrustedPeer, id: unknown, params: Record<string, unknown>): A2aHttpReply {
    const task = typeof params.id === 'string' ? tasks.get(params.id) : undefined;
    if (!task || task.peer !== peer.name) return rpcError(id, ERR_TASK, 'no such task');
    if (task.state !== 'input-required' && task.state !== 'held') return rpcError(id, ERR_TASK, 'the task is not cancelable');
    return rpcResult(id, taskView(tasks.update(task.taskId, { state: 'cancelled' }), peer));
  }

  return async (request: A2aRequest): Promise<A2aHttpReply> => {
    if (request.path !== A2A_PATH) return { status: 404, body: { error: 'not-found' } };
    let rpc: { id?: unknown; method?: unknown; params?: unknown };
    try {
      rpc = JSON.parse(request.body) as typeof rpc;
    } catch {
      return rpcError(null, ERR_PARSE, 'the body is not JSON');
    }
    const id = rpc.id;
    const params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as Record<string, unknown>;
    if (rpc.method === 'omc/knock') return knock(options.stateDir, request, id, params);

    const peer = authenticate(options.stateDir, request);
    if (!peer) return { status: 403, body: { error: 'peer-not-accepted' } };
    switch (rpc.method) {
      case 'SendMessage':
      case 'message/send':
        return sendMessage(peer, id, params);
      case 'GetTask':
      case 'tasks/get':
        return getTask(peer, id, params);
      case 'CancelTask':
      case 'tasks/cancel':
        return cancelTask(peer, id, params);
      default:
        return rpcError(id, ERR_METHOD, 'method not found');
    }
  };
}

function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

function readBody(request: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        request.destroy();
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function send(response: ServerResponse, reply: A2aHttpReply): void {
  response.writeHead(reply.status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(reply.body));
}

/** Starts the server on loopback and returns its URL. Refuses while OMC_A2A is not 1, and for any other host. */
export async function startA2aServer(options: A2aServerOptions): Promise<{ url: string; close(): Promise<void> }> {
  if (!a2aSwitchOn(options.env)) throw new Error(A2A_SWITCH_MESSAGE);
  const host = options.host ?? '127.0.0.1';
  if (!isLoopback(host)) throw new Error('the A2A server binds to loopback only in this release');
  const handle = createA2aHandler(options);
  const server = createServer(async (incoming, outgoing) => {
    try {
      const body = await readBody(incoming);
      if (body === undefined) {
        send(outgoing, { status: 413, body: { error: 'body-too-large' } });
        return;
      }
      const reply = await handle({
        path: incoming.url ?? '',
        headers: incoming.headers as Record<string, string | undefined>,
        body,
      });
      send(outgoing, reply);
    } catch {
      send(outgoing, { status: 500, body: { error: 'internal' } });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://${host}:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
