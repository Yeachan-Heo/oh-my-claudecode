/**
 * `omc a2a serve`: the A2A server. It answers the JSON-RPC methods SendMessage, GetTask and CancelTask (and the pre-1.0 names
 * message/send, tasks/get and tasks/cancel) at A2A_PATH. A caller is a peer accepted in trust.json; it signs each request with its
 * identity key, addressed to this instance (request-sig.ts), and this instance signs each reply with its own key.
 *
 * SendMessage accepts a message at once: it answers with the task in state working, and the run goes on in the background. The
 * caller reads the outcome with GetTask. A finished task carries its reply; a task the guard held, or that needs an owner
 * decision, carries no reply.
 *
 * With OMC_A2A_GUARD=1 the protected channel is on: the message and the reply travel as sealed envelopes (channel.ts), and the
 * guard (guard.ts) checks each message in both directions. An incoming message the guard does not pass is held for the owner:
 * its text stays in the task until `omc a2a tasks approve` or `reject` decides on it. A reply the guard does not pass fails the
 * task, and the reply is never returned.
 *
 * The server binds to loopback only. Switch: OMC_A2A=1.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { A2A_SWITCH_MESSAGE, a2aSwitchOn } from './commands.js';
import { open as openEnvelope, readChannel, seal, type Envelope } from './channel.js';
import { checkMessage, guardEnabled } from './guard.js';
import { A2A_PATH, REPLY_SIGNATURE_HEADER, signReply, verifyRequest, type RequestSignature } from './request-sig.js';
import { ContextOwnershipError, MessageOwnershipError, TaskStore, isUuid, tasksFileOf, toA2ATaskState, type TaskRecord } from './tasks.js';
import { parseCard, readIdentity, readTrust, writeTrust, type Identity, type PeerCard, type TrustedPeer } from './trust.js';

export interface A2aCoreInput {
  text: string;
  contextId: string;
  peer: string;
  /** True when a run already started for this context, so the core resumes its claude session instead of creating it. */
  resume: boolean;
  /** The directory the run starts in: the one the server had when it accepted the task, where the claude session lives. */
  cwd: string;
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
/** Peers that may wait as pending at once. A knock beyond that is refused until the owner decides on one of them. */
const MAX_PENDING_KNOCKS = 20;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const NO_IDENTITY = 'no identity in this state dir: run omc a2a id first';

const ERR_PARSE = -32700;
const ERR_METHOD = -32601;
const ERR_PARAMS = -32602;
const ERR_TASK = -32001;
const ERR_LIMIT = -32002;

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

function signatureOf(request: A2aRequest): RequestSignature | undefined {
  const signature = request.headers['x-a2a-sig'];
  const recipient = request.headers['x-a2a-to'];
  const time = request.headers['x-a2a-time'];
  if (signature === undefined || recipient === undefined || time === undefined) return undefined;
  return { signature, recipient, time };
}

/** Refuses a request unless the named peer is accepted and the signature checks, addressed to this instance, inside the window. */
function authenticate(stateDir: string, ownKey: string, request: A2aRequest): TrustedPeer | undefined {
  const peer = findAcceptedPeer(stateDir, request.headers['x-a2a-peer']);
  const signature = signatureOf(request);
  if (!peer || !signature) return undefined;
  return verifyRequest(peer.publicKey, request.path, request.body, signature, ownKey) ? peer : undefined;
}

/**
 * A card that asks to become a peer: the caller signs the knock with the key in the card, and the card is kept as a pending peer
 * until `peers accept`. A card that uses this instance's name or key is refused; a name held by another key is refused; a known
 * key gets its current status back and nothing changes.
 */
function knock(stateDir: string, identity: Identity, request: A2aRequest, id: unknown, params: unknown): A2aHttpReply {
  let card: PeerCard;
  try {
    card = parseCard((params as { card?: unknown } | undefined)?.card);
  } catch (error) {
    return rpcError(id, ERR_PARAMS, error instanceof Error ? error.message : String(error));
  }
  if (request.headers['x-a2a-peer'] !== card.name) return rpcError(id, ERR_PARAMS, 'the header names another peer than the card');
  const signature = signatureOf(request);
  if (!signature || !verifyRequest(card.publicKey, request.path, request.body, signature, '')) {
    return { status: 403, body: { error: 'peer-not-accepted' } };
  }
  if (card.name === identity.name || card.publicKey === identity.publicKey) {
    return rpcError(id, ERR_PARAMS, 'that card is this instance');
  }
  const store = readTrust(stateDir);
  const sameName = store.peers.find((peer) => peer.name === card.name);
  if (sameName && sameName.publicKey !== card.publicKey) {
    return rpcError(id, ERR_PARAMS, `the name ${card.name} belongs to another instance`);
  }
  const sameKey = store.peers.find((peer) => peer.publicKey === card.publicKey);
  if (sameKey) return rpcResult(id, { status: sameKey.status });
  if (store.peers.filter((peer) => peer.status === 'pending').length >= MAX_PENDING_KNOCKS) {
    return rpcError(id, ERR_LIMIT, 'too many pending peers: the owner has to decide on them first');
  }
  writeTrust(stateDir, { peers: [...store.peers, { ...card, status: 'pending' }] });
  return rpcResult(id, { status: 'pending' });
}

/**
 * Runs the core on one text and stores its answer. A reply is stored only when the outgoing guard passes it; a failed run or a
 * withheld reply ends the task as failed, with the reason in its note.
 */
async function answerTask(input: {
  tasks: TaskStore;
  core: A2aCore;
  env: NodeJS.ProcessEnv;
  taskId: string;
  peer: string;
  text: string;
  /** Whether the reply passes the outgoing guard: the guard switch of this run, or always for an owner's approval. */
  outgoingGuard: boolean;
}): Promise<void> {
  const { tasks, taskId } = input;
  const task = tasks.get(taskId);
  if (!task) throw new Error(`no task ${taskId}`);
  const resume = tasks.sessionStartedFor(task.contextId);
  // The session is recorded before the run starts, so a run that is cancelled or withheld later still leaves it on disk.
  tasks.update(taskId, { state: 'running', note: undefined, reply: undefined, sessionStarted: true });
  let answer: { text: string; inputRequired?: boolean };
  try {
    answer = await input.core({
      text: input.text,
      contextId: task.contextId,
      peer: input.peer,
      resume,
      cwd: task.cwd,
    });
  } catch {
    tasks.update(taskId, { state: 'failed', note: 'the core failed to answer this message' });
    return;
  }
  if (input.outgoingGuard) {
    const outgoing = await checkMessage(answer.text, input.env);
    if (!outgoing.ok) {
      tasks.update(taskId, { state: 'failed', note: `blocked-by-guard: the reply was withheld (${outgoing.reason})` });
      return;
    }
  }
  tasks.update(
    taskId,
    answer.inputRequired
      ? { state: 'input-required', reply: answer.text, message: undefined }
      : { state: 'done', reply: answer.text, message: undefined },
  );
}

/**
 * The owner's decision on a held message: approve runs the core on the kept text, reject cancels the task and drops the text. The
 * text stays with the task until a run of it succeeds, so a run that failed can be approved again. The task is read from the store,
 * so the server and the owner's command act on the same file.
 */
export async function decideHeldTask(options: {
  stateDir: string;
  core: A2aCore;
  env: NodeJS.ProcessEnv;
  taskId: string;
  approve: boolean;
}): Promise<TaskRecord> {
  const tasks = new TaskStore(tasksFileOf(options.stateDir));
  const held = tasks.get(options.taskId);
  if (!held || (held.state !== 'held' && held.state !== 'failed') || held.message === undefined) {
    throw new Error(`no held task ${options.taskId}`);
  }
  if (!options.approve) return tasks.update(held.taskId, { state: 'cancelled', message: undefined, note: undefined });
  // A task stored before its directory was recorded has none: its run would start in the caller's directory, so approve refuses it.
  if (!held.cwd) {
    throw new Error(`task ${held.taskId} has no recorded working directory, so approve cannot run it where it was accepted; reject it instead`);
  }
  // The guard held this message, so its reply is checked whatever the owner's shell says about OMC_A2A_GUARD.
  await answerTask({
    tasks,
    core: options.core,
    env: options.env,
    taskId: held.taskId,
    peer: held.peer,
    text: held.message,
    outgoingGuard: true,
  });
  const done = tasks.get(held.taskId);
  if (!done) throw new Error(`no task ${held.taskId}`);
  return done;
}

/** The handler of one request: pure, so the tests and the HTTP server share it. */
export function createA2aHandler(options: A2aServerOptions): (request: A2aRequest) => Promise<A2aHttpReply> {
  const identity = readIdentity(options.stateDir);
  if (!identity) throw new Error(NO_IDENTITY);
  const tasks = new TaskStore(tasksFileOf(options.stateDir));
  const guard = guardEnabled(options.env);
  const cwd = process.cwd();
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
    const failure = task.state === 'failed' && task.note ? { error: task.note } : {};
    return { id: task.taskId, contextId: task.contextId, status: { state: toA2ATaskState(task.state) }, ...reply, ...failure };
  }

  /** The text of a new message: its plain text parts, or with the guard on the sealed body opened with this instance's key. */
  function messageText(params: Record<string, unknown>): string | { error: string } {
    if (!guard) return textOf(params.message);
    const channelKey = ownChannel?.privateKey;
    if (!channelKey) return { error: 'the protected channel has no keys' };
    if (!params.sealed || typeof params.sealed !== 'object') {
      return { error: 'the message needs a sealed body while the protected channel is on' };
    }
    try {
      return openEnvelope(params.sealed as Envelope, channelKey);
    } catch {
      return { error: 'the sealed body does not open with this instance key' };
    }
  }

  /** The run of one accepted message: the guard on the incoming text, then the core. A failure ends the task as failed. */
  function runInBackground(peer: TrustedPeer, taskId: string, text: string): void {
    const run = async (): Promise<void> => {
      if (guard) {
        const incoming = await checkMessage(text, options.env);
        if (!incoming.ok) {
          tasks.update(taskId, { state: 'held', message: text });
          return;
        }
      }
      await answerTask({ tasks, core: options.core, env: options.env, taskId, peer: peer.name, text, outgoingGuard: guard });
    };
    run().catch(() => {
      tasks.update(taskId, { state: 'failed', note: 'the server could not finish this task' });
    });
  }

  function sendMessage(peer: TrustedPeer, id: unknown, params: Record<string, unknown>): A2aHttpReply {
    const message = (params.message ?? {}) as { messageId?: unknown; contextId?: unknown };
    if (typeof message.messageId !== 'string' || message.messageId === '') {
      return rpcError(id, ERR_PARAMS, 'SendMessage needs a messageId');
    }
    if (message.contextId !== undefined && !isUuid(message.contextId)) {
      return rpcError(id, ERR_PARAMS, 'contextId must be a UUID');
    }
    let opened: { task: TaskRecord; created: boolean };
    try {
      opened = tasks.open({
        peer: peer.name,
        messageId: message.messageId,
        cwd,
        ...(typeof message.contextId === 'string' ? { contextId: message.contextId } : {}),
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
      tasks.update(opened.task.taskId, { state: 'failed', note: text.error });
      return rpcError(id, ERR_PARAMS, text.error);
    }
    const running = tasks.update(opened.task.taskId, { state: 'running' });
    runInBackground(peer, opened.task.taskId, text);
    return rpcResult(id, taskView(running, peer));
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
    return rpcResult(id, taskView(tasks.update(task.taskId, { state: 'cancelled', message: undefined }), peer));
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
    if (rpc.method === 'omc/knock') return knock(options.stateDir, identity, request, id, params);

    const peer = authenticate(options.stateDir, identity.publicKey, request);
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
      // Past the limit the rest of the body is read and dropped, so the 413 is sent on a live socket.
      if (size > MAX_BODY_BYTES) return;
      chunks.push(chunk);
    });
    request.on('end', () => resolve(size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** Sends a reply; with a request signature, the reply carries this instance's signature over it. */
function send(response: ServerResponse, reply: A2aHttpReply, privateKey: string, requestSignature: string | undefined): void {
  const text = JSON.stringify(reply.body);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (requestSignature !== undefined) headers[REPLY_SIGNATURE_HEADER] = signReply(privateKey, requestSignature, text);
  response.writeHead(reply.status, headers);
  response.end(text);
}

/** Starts the server on loopback and returns its URL. Refuses while OMC_A2A is not 1, and for any other host. */
export async function startA2aServer(options: A2aServerOptions): Promise<{ url: string; close(): Promise<void> }> {
  if (!a2aSwitchOn(options.env)) throw new Error(A2A_SWITCH_MESSAGE);
  const host = options.host ?? '127.0.0.1';
  if (!isLoopback(host)) throw new Error('the A2A server binds to loopback only in this release');
  const identity = readIdentity(options.stateDir);
  if (!identity) throw new Error(NO_IDENTITY);
  const handle = createA2aHandler(options);
  const server = createServer(async (incoming, outgoing) => {
    const header = incoming.headers['x-a2a-sig'];
    const requestSignature = typeof header === 'string' ? header : undefined;
    try {
      const body = await readBody(incoming);
      if (body === undefined) {
        send(outgoing, { status: 413, body: { error: 'body-too-large' } }, identity.privateKey, requestSignature);
        return;
      }
      const reply = await handle({
        path: incoming.url ?? '',
        headers: incoming.headers as Record<string, string | undefined>,
        body,
      });
      send(outgoing, reply, identity.privateKey, requestSignature);
    } catch {
      send(outgoing, { status: 500, body: { error: 'internal' } }, identity.privateKey, requestSignature);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      // Only the instance that holds the port may mark the tasks of the last run as failed: a second instance that cannot bind must
      // leave the file to the running one.
      new TaskStore(tasksFileOf(options.stateDir)).failInterrupted();
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://${host}:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
