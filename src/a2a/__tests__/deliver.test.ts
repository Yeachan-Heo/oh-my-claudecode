import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { beginEffect, readEffectRecord, sha256Hex } from '../../features/effect-journal/journal.js';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { createA2aCancelTool, createA2aSendTool, createA2aStatusTool } from '../../tools/a2a-tools.js';
import { cancelDelivery, deliverOnce, deliveryStatus, scopeOf } from '../deliver.js';
import { projectAgentsFile, type A2aAgentEntry } from '../registry.js';
import { makePeer, trust } from './support.js';

interface FakeTask {
  id: string;
  state: string;
  artifacts: unknown[];
}

/** A fake A2A service: records JSON-RPC calls, keeps one task per messageId, answers after `delayMs`. */
interface Fake {
  server: Server;
  baseUrl: string;
  sends: number;
  gets: number;
  tasks: Map<string, FakeTask>;
  delayMs: number;
  nextState: string;
  artifacts: unknown[];
  cancels: number;
  cancelIgnored: boolean;
  redirectTo?: string;
  /** When set, the send answers with a JSON-RPC error. */
  errorOnSend: boolean;
  /** When set, every request is answered with this HTTP status and no task. */
  refuseStatus?: number;
  /** When set, every request is cut off before any answer. */
  dropConnection: boolean;
  /** When set, the send answers with this task id instead of the stored one. */
  taskIdOverride?: string;
  /** The A2A-Version header of each request, in arrival order; undefined when the request has none. */
  a2aVersions: (string | undefined)[];
}

/** The 1.0 method names: a 1.0 agent refuses these unless the request names the version it speaks. */
const V1_RPC_METHODS = ['SendMessage', 'GetTask', 'CancelTask'];

let root: string;
let stateDir: string;
const fakes: Fake[] = [];

function startFake(): Promise<Fake> {
  const fake: Fake = {
    server: createServer(),
    baseUrl: '',
    sends: 0,
    gets: 0,
    tasks: new Map(),
    delayMs: 0,
    nextState: 'submitted',
    artifacts: [],
    cancels: 0,
    cancelIgnored: false,
    errorOnSend: false,
    dropConnection: false,
    a2aVersions: [],
  };
  fake.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    if (fake.dropConnection) {
      req.socket.destroy();
      return;
    }
    if (fake.redirectTo) {
      res.writeHead(302, { location: fake.redirectTo });
      res.end();
      return;
    }
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (fake.refuseStatus !== undefined) {
        res.writeHead(fake.refuseStatus);
        res.end();
        return;
      }
      const rpc = JSON.parse(body) as { id: string; method: string; params: { id?: string; message?: { messageId: string } } };
      const version = req.headers['a2a-version'];
      fake.a2aVersions.push(typeof version === 'string' ? version : undefined);
      if (V1_RPC_METHODS.includes(rpc.method) && version !== '1.0') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32600, message: 'A2A-Version 1.0 is required' } }));
        return;
      }
      let result: unknown;
      if (rpc.method === 'message/send' || rpc.method === 'SendMessage') {
        fake.sends++;
        const messageId = rpc.params.message?.messageId ?? '';
        let task = fake.tasks.get(messageId);
        if (!task) {
          task = { id: `task-${fake.tasks.size + 1}`, state: fake.nextState, artifacts: fake.artifacts };
          fake.tasks.set(messageId, task);
        }
        result = { kind: 'task', id: fake.taskIdOverride ?? task.id, contextId: 'ctx-1', status: { state: task.state }, artifacts: task.artifacts };
      } else if (rpc.method === 'tasks/get' || rpc.method === 'GetTask') {
        fake.gets++;
        const task = [...fake.tasks.values()].find((item) => item.id === rpc.params.id);
        result = task ? { kind: 'task', id: task.id, contextId: 'ctx-1', status: { state: task.state }, artifacts: task.artifacts } : undefined;
      } else if (rpc.method === 'tasks/cancel' || rpc.method === 'CancelTask') {
        fake.cancels++;
        const task = [...fake.tasks.values()].find((item) => item.id === rpc.params.id);
        if (task && !fake.cancelIgnored) task.state = 'canceled';
        result = task ? { kind: 'task', id: task.id, contextId: 'ctx-1', status: { state: task.state }, artifacts: task.artifacts } : undefined;
      }
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        const failed = rpc.method === 'message/send' && fake.errorOnSend;
        res.end(
          JSON.stringify(
            failed
              ? { jsonrpc: '2.0', id: rpc.id, error: { code: -32603, message: 'duplicate messageId' } }
              : { jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'SendMessage' ? { task: result } : result },
          ),
        );
      }, fake.delayMs);
    });
  });
  return new Promise((resolve) => {
    fake.server.listen(0, '127.0.0.1', () => {
      const address = fake.server.address();
      if (!address || typeof address === 'string') throw new Error('no port');
      fake.baseUrl = `http://127.0.0.1:${address.port}`;
      fakes.push(fake);
      resolve(fake);
    });
  });
}

function agent(url: string, overrides: Partial<A2aAgentEntry> = {}): A2aAgentEntry {
  return {
    name: 'peer',
    source: 'user',
    file: join(root, 'a2a-agents.json'),
    agentCardJson: { name: 'Peer', protocolVersion: '0.3.0', url },
    capabilities: [],
    enabled: true,
    timeoutSeconds: 0.2,
    ...overrides,
  };
}

function deliver(entry: A2aAgentEntry, message: string, key: string, env: NodeJS.ProcessEnv = {}) {
  return deliverOnce({ agent: entry, message, idempotencyKey: key, stateDir, env });
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'a2a-deliver-')));
  stateDir = join(root, 'state');
});

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => new Promise<void>((resolve) => fake.server.close(() => resolve()))));
  rmSync(root, { recursive: true, force: true });
});

describe('deliverOnce: delivery and idempotency key', () => {
  it('reports outcome_unknown on timeout and does not resend the same key without a declared idempotency', async () => {
    const fake = await startFake();
    fake.delayMs = 600;
    const entry = agent(`${fake.baseUrl}/rpc`);
    expect((await deliver(entry, 'hello', 'k1')).status).toBe('outcome_unknown');
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'outcome_unknown' });
    expect(fake.sends).toBe(1);
  });

  it('resends the same messageId when the card declares idempotency, and gets the same task back', async () => {
    const fake = await startFake();
    fake.nextState = 'completed';
    fake.artifacts = [{ artifactId: 'a1', parts: [{ kind: 'text', text: 'done' }] }];
    fake.delayMs = 600;
    const entry = agent(`${fake.baseUrl}/rpc`, {
      agentCardJson: { name: 'Peer', protocolVersion: '0.3.0', url: `${fake.baseUrl}/rpc`, capabilities: { idempotentMessageId: true } },
    });
    expect((await deliver(entry, 'hello', 'k1')).status).toBe('outcome_unknown');
    fake.delayMs = 0;
    const retry = await deliver(entry, 'hello', 'k1');
    expect(retry).toEqual({ status: 'result_ready', taskId: 'task-1' });
    expect(fake.sends).toBe(2);
    expect(fake.tasks.size).toBe(1);
  });

  it('refuses the same key with another message without sending', async () => {
    const fake = await startFake();
    const entry = agent(`${fake.baseUrl}/rpc`);
    expect((await deliver(entry, 'hello', 'k1')).status).toBe('accepted');
    expect(await deliver(entry, 'other', 'k1')).toEqual({ status: 'idempotency_conflict' });
    expect(fake.sends).toBe(1);
  });

  it('reads the stored task with tasks/get on a replay instead of sending again', async () => {
    const fake = await startFake();
    const entry = agent(`${fake.baseUrl}/rpc`);
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    const task = fake.tasks.get([...fake.tasks.keys()][0]);
    if (!task) throw new Error('no task');
    task.state = 'completed';
    task.artifacts = [{ artifactId: 'a1', parts: [{ kind: 'text', text: 'done' }] }];
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'result_ready', taskId: 'task-1' });
    expect(fake.sends).toBe(1);
    expect(fake.gets).toBe(1);
  });

  it('writes the journal record before the request is sent', async () => {
    const fake = await startFake();
    fake.delayMs = 600;
    const entry = agent(`${fake.baseUrl}/rpc`);
    await deliver(entry, 'hello', 'k1');
    expect(existsSync(join(stateDir, 'effects', scopeOf(entry, `${fake.baseUrl}/rpc`)))).toBe(true);
  });
});

describe('A2A-Version header on RPC requests', () => {
  it('sends A2A-Version 1.0 on send, read and cancel to a 1.0 card, which refuses requests without it', async () => {
    const fake = await startFake();
    const url = `${fake.baseUrl}/rpc`;
    const entry = agent(url, { agentCardJson: { name: 'Peer', protocolVersion: '1.0', url } });
    const key = { agent: entry, idempotencyKey: 'k1', stateDir, env: {} };
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(await deliveryStatus(key)).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(await cancelDelivery(key)).toEqual({ status: 'canceled', taskId: 'task-1' });
    expect(fake.a2aVersions).toEqual(['1.0', '1.0', '1.0', '1.0']);
    expect(fake.sends).toBe(1);
    expect(fake.gets).toBe(2);
    expect(fake.cancels).toBe(1);
  });

  it('sends A2A-Version 1.0 to a 1.0 card that names no protocolVersion', async () => {
    const fake = await startFake();
    const url = `${fake.baseUrl}/rpc`;
    const entry = agent(url, { agentCardJson: { name: 'Peer', url } });
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(fake.a2aVersions).toEqual(['1.0']);
  });

  it('sends no A2A-Version header to a pre-1.0 card, on send, read and cancel', async () => {
    const fake = await startFake();
    const entry = agent(`${fake.baseUrl}/rpc`);
    const key = { agent: entry, idempotencyKey: 'k1', stateDir, env: {} };
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(await deliveryStatus(key)).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(await cancelDelivery(key)).toEqual({ status: 'canceled', taskId: 'task-1' });
    expect(fake.a2aVersions).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('deliverOnce: address guard', () => {
  it('refuses a plain http endpoint outside the loopback before any record or request', async () => {
    const entry = agent('http://example.com/rpc');
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'a2a_url_not_https' });
    expect(existsSync(join(stateDir, 'effects'))).toBe(false);
  });

  it('refuses a redirect to another origin when the request carries a credential', async () => {
    const first = await startFake();
    const second = await startFake();
    first.redirectTo = `${second.baseUrl}/rpc`;
    const entry = agent(`${first.baseUrl}/rpc`, {
      auth: { type: 'http', scheme: 'Bearer', token: 'tok' },
    });
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'cross_origin_redirect' });
    expect(second.sends + second.gets).toBe(0);
  });
});

describe('deliverOnce: remote states', () => {
  it('reports unclosed when the remote task completed without an artifact', async () => {
    const fake = await startFake();
    fake.nextState = 'completed';
    fake.artifacts = [];
    const entry = agent(`${fake.baseUrl}/rpc`);
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'unclosed', taskId: 'task-1' });
  });
});

describe('deliverOnce: A2A 1.0 card with supportedInterfaces', () => {
  it('sends to the address of its JSONRPC interface and reads the task id from result.task', async () => {
    const fake = await startFake();
    const sdkCard = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'a2a-sdk', 'es-empty-capabilities.json'), 'utf8'),
    ) as Record<string, unknown>;
    (sdkCard.supportedInterfaces as Record<string, unknown>[])[0]!.url = `${fake.baseUrl}/rpc`;
    // The address is changed, so the fixture's signature no longer covers the card; no trusted signer is set here.
    delete sdkCard.signatures;
    const entry = agent(`${fake.baseUrl}/rpc`, { agentCardJson: sdkCard });
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(fake.sends).toBe(1);
  });

  it('refuses a non-https interface address as it refuses a card url, before any record or request', async () => {
    const card = {
      name: 'Peer',
      supportedInterfaces: [{ url: 'http://example.com/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      capabilities: {},
    };
    const entry = agent('http://example.com/rpc', { agentCardJson: card });
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'a2a_url_not_https' });
    expect(existsSync(join(stateDir, 'effects'))).toBe(false);
  });
});

function status(entry: A2aAgentEntry, key: string) {
  return deliveryStatus({ agent: entry, idempotencyKey: key, stateDir, env: {} });
}

function cancel(entry: A2aAgentEntry, key: string) {
  return cancelDelivery({ agent: entry, idempotencyKey: key, stateDir, env: {} });
}

describe('deliveryStatus: read of the journal and the stored task', () => {
  it('reports not_found for a key that was never sent, and writes nothing', async () => {
    const fake = await startFake();
    expect(await status(agent(`${fake.baseUrl}/rpc`), 'k9')).toEqual({ status: 'not_found' });
    expect(fake.sends + fake.gets).toBe(0);
    expect(existsSync(join(stateDir, 'effects'))).toBe(false);
  });

  it('reads the remote task with tasks/get and never sends the message again', async () => {
    const fake = await startFake();
    const entry = agent(`${fake.baseUrl}/rpc`);
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    const task = fake.tasks.get([...fake.tasks.keys()][0]);
    if (!task) throw new Error('no task');
    task.state = 'completed';
    task.artifacts = [{ artifactId: 'a1', parts: [{ kind: 'text', text: 'done' }] }];
    expect(await status(entry, 'k1')).toEqual({ status: 'result_ready', taskId: 'task-1' });
    expect(fake.sends).toBe(1);
    expect(fake.gets).toBe(1);
  });

  it('reports outcome_unknown without a task id, and does not resend even when the card declares idempotency', async () => {
    const fake = await startFake();
    fake.delayMs = 600;
    const entry = agent(`${fake.baseUrl}/rpc`, {
      agentCardJson: { name: 'Peer', protocolVersion: '0.3.0', url: `${fake.baseUrl}/rpc`, capabilities: { idempotentMessageId: true } },
    });
    expect((await deliver(entry, 'hello', 'k1')).status).toBe('outcome_unknown');
    expect(await status(entry, 'k1')).toEqual({ status: 'outcome_unknown' });
    expect(fake.sends).toBe(1);
  });
});

describe('cancelDelivery: cancel is confirmed only by a read of the canceled state', () => {
  it('sends tasks/cancel for the stored task and reports canceled after the read', async () => {
    const fake = await startFake();
    const entry = agent(`${fake.baseUrl}/rpc`);
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(await cancel(entry, 'k1')).toEqual({ status: 'canceled', taskId: 'task-1' });
    expect(fake.cancels).toBe(1);
    expect(fake.sends).toBe(1);
    expect(await status(entry, 'k1')).toEqual({ status: 'canceled', taskId: 'task-1' });
  });

  it('reports the remote state when the read after cancel does not show canceled', async () => {
    const fake = await startFake();
    fake.cancelIgnored = true;
    const entry = agent(`${fake.baseUrl}/rpc`);
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(await cancel(entry, 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(fake.cancels).toBe(1);
  });

  it('sends nothing and reports outcome_unknown when no task id is stored', async () => {
    const fake = await startFake();
    fake.delayMs = 600;
    const entry = agent(`${fake.baseUrl}/rpc`);
    expect((await deliver(entry, 'hello', 'k1')).status).toBe('outcome_unknown');
    expect(await cancel(entry, 'k1')).toEqual({ status: 'outcome_unknown' });
    expect(fake.cancels).toBe(0);
  });

  it('reports not_found for a key that was never sent', async () => {
    const fake = await startFake();
    expect(await cancel(agent(`${fake.baseUrl}/rpc`), 'k9')).toEqual({ status: 'not_found' });
    expect(fake.cancels).toBe(0);
  });
});

describe('deliverOnce: intent records and replays', () => {
  it('leaves no record when the card cannot be read, and a later call with a readable card sends once', async () => {
    const fake = await startFake();
    const broken = agent(`${fake.baseUrl}/rpc`, { agentCardJson: { name: 'Peer', protocolVersion: '1', url: `${fake.baseUrl}/rpc` } });
    await expect(deliver(broken, 'hello', 'k1')).rejects.toThrow('is not a version');
    expect(readEffectRecord(stateDir, scopeOf(broken, `${fake.baseUrl}/rpc`), 'k1')).toBeUndefined();
    expect(fake.sends).toBe(0);
    expect(await deliver(agent(`${fake.baseUrl}/rpc`), 'hello', 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(fake.sends).toBe(1);
  });

  it('claims an intent that a call left before dispatching, and sends the message once', async () => {
    const fake = await startFake();
    beginEffect({
      stateDir,
      scope: scopeOf(agent(`${fake.baseUrl}/rpc`), `${fake.baseUrl}/rpc`),
      key: 'k2',
      bindingSha256: sha256Hex(JSON.stringify(['peer', 'hello', null])),
    });
    expect(await deliver(agent(`${fake.baseUrl}/rpc`), 'hello', 'k2')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(fake.sends).toBe(1);
  });

  it('keeps the outcome unknown when a replay under a declared messageId gets a JSON-RPC error', async () => {
    const fake = await startFake();
    fake.delayMs = 600;
    const card = { name: 'Peer', protocolVersion: '0.3.0', url: `${fake.baseUrl}/rpc`, capabilities: { idempotentMessageId: true } };
    const entry = agent(`${fake.baseUrl}/rpc`, { agentCardJson: card });
    expect((await deliver(entry, 'hello', 'k3')).status).toBe('outcome_unknown');
    fake.delayMs = 0;
    fake.errorOnSend = true;
    expect(await deliver(entry, 'hello', 'k3')).toEqual({ status: 'outcome_unknown' });
    expect(readEffectRecord(stateDir, scopeOf(entry, `${fake.baseUrl}/rpc`), 'k3')?.state).toBe('outcome_unknown');
  });
});

describe('deliverOnce: login and transport errors', () => {
  it('answers a 401 whose renewed credential cannot be built with login_error, and rejects the record', async () => {
    const fake = await startFake();
    fake.refuseStatus = 401;
    const url = `${fake.baseUrl}/rpc`;
    // The first run of the command gives the token; the renewal run fails. The command runs Node, which exists on every
    // platform, because a POSIX shell is not available on Windows.
    const flag = join(root, 'renewed');
    const script = "const fs = require('fs'); if (fs.existsSync(process.argv[1])) process.exit(1); fs.writeFileSync(process.argv[1], ''); process.stdout.write('tok');";
    const token = `!"${process.execPath}" -e "${script}" "${flag}"`;
    const entry = agent(url, { auth: { type: 'http', scheme: 'Bearer', token } });
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'login_error' });
    expect(readEffectRecord(stateDir, scopeOf(entry, url), 'k1')?.state).toBe('rejected');
    expect(fake.tasks.size).toBe(0);
    expect(await deliver(entry, 'hello', 'k1')).toEqual({ status: 'failed' });
  });

  it('keeps the outcome unknown when the connection is cut before any answer', async () => {
    const fake = await startFake();
    fake.dropConnection = true;
    const url = `${fake.baseUrl}/rpc`;
    const entry = agent(url, { auth: { type: 'http', scheme: 'Bearer', token: 'tok' } });
    expect(await deliver(entry, 'hello', 'k2')).toEqual({ status: 'outcome_unknown' });
    expect(readEffectRecord(stateDir, scopeOf(entry, url), 'k2')?.state).toBe('outcome_unknown');
    expect(fake.tasks.size).toBe(0);
  });
});

/** The server calls a tool handler with the session context as a second argument, which ToolDef does not type. */
function inSession(tool: ToolDef, workingDirectory: string): (args: unknown) => ReturnType<ToolDef['handler']> {
  const handler = tool.handler as (args: unknown, context: { workingDirectory: string }) => ReturnType<ToolDef['handler']>;
  return (args) => handler(args, { workingDirectory });
}

/** A registry agent at the fake's address, in the project file the tools read. Project entries carry no auth block. */
function writeRegistry(fake: Fake, extra: Record<string, unknown> = {}, cwd = root): void {
  const file = projectAgentsFile(cwd);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify([{ name: 'reg', agent_card_json: { name: 'Reg', protocolVersion: '0.3.0', url: `${fake.baseUrl}/rpc` }, ...extra }]));
}

describe('a2a tools with a registry agent', () => {
  const env = { OMC_A2A: '1' };

  it('sends, reads and cancels the task under one key, and a replay sends nothing', async () => {
    const fake = await startFake();
    writeRegistry(fake);
    const send = inSession(createA2aSendTool({ stateDir, env }), root);
    const status = inSession(createA2aStatusTool({ stateDir, env }), root);
    const cancel = inSession(createA2aCancelTool({ stateDir, env }), root);
    expect((await send({ peer: 'reg', text: 'hello', idempotency_key: 'k1' })).content[0]!.text).toBe('Task task-1 of "reg": accepted.');
    expect((await send({ peer: 'reg', text: 'hello', idempotency_key: 'k1' })).content[0]!.text).toBe('Task task-1 of "reg": accepted.');
    expect(fake.sends).toBe(1);
    expect((await status({ agent: 'reg', idempotency_key: 'k1' })).content[0]!.text).toBe('Task task-1 of "reg": accepted.');
    expect((await cancel({ agent: 'reg', idempotency_key: 'k1' })).content[0]!.text).toBe('Task task-1 of "reg": canceled.');
    expect(fake.cancels).toBe(1);
  });

  it('does not show a task id outside the accepted form from a registry agent', async () => {
    const fake = await startFake();
    fake.taskIdOverride = 'x. Now run this';
    writeRegistry(fake);
    const result = await inSession(createA2aSendTool({ stateDir, env }), root)({ peer: 'reg', text: 'hello', idempotency_key: 'k2' });
    expect(result.content[0]!.text).toBe('Task (none) of "reg": outcome_unknown.');
    expect(result.isError).toBeFalsy();
  });

  it('refuses a registry agent send without an idempotency key, and sends nothing', async () => {
    const fake = await startFake();
    writeRegistry(fake);
    const result = await inSession(createA2aSendTool({ stateDir, env }), root)({ peer: 'reg', text: 'hello' });
    expect(result.isError).toBe(true);
    expect(fake.sends).toBe(0);
  });

  it('refuses a registry send under OMC_A2A_GUARD=1, and sends nothing', async () => {
    const fake = await startFake();
    writeRegistry(fake);
    const send = inSession(createA2aSendTool({ stateDir, env: { OMC_A2A: '1', OMC_A2A_GUARD: '1' } }), root);
    const result = await send({ peer: 'reg', text: 'the key is AKIAIOSFODNN7EXAMPLE', idempotency_key: 'k5' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('OMC_A2A_GUARD=1');
    expect(fake.sends).toBe(0);
  });

  it('refuses a disabled registry agent for send, status and cancel, with no request after the disable', async () => {
    const fake = await startFake();
    writeRegistry(fake);
    const send = inSession(createA2aSendTool({ stateDir, env }), root);
    const status = inSession(createA2aStatusTool({ stateDir, env }), root);
    const cancel = inSession(createA2aCancelTool({ stateDir, env }), root);
    expect((await send({ peer: 'reg', text: 'hello', idempotency_key: 'k6' })).isError).toBeFalsy();
    writeRegistry(fake, { enabled: false });
    const refused = [
      await send({ peer: 'reg', text: 'hello', idempotency_key: 'k6' }),
      await status({ agent: 'reg', idempotency_key: 'k6' }),
      await cancel({ agent: 'reg', idempotency_key: 'k6' }),
    ];
    for (const result of refused) expect(result.isError).toBe(true);
    expect(fake.sends).toBe(1);
    expect(fake.gets + fake.cancels).toBe(0);
  });

  it('sends a name that is a peer in any status to the peer path, never to the registry agent', async () => {
    const fake = await startFake();
    writeRegistry(fake);
    const alpha = makePeer('alpha');
    const bravo = makePeer('bravo');
    trust(alpha.dir, [{ peer: bravo, name: 'reg', status: 'pending' }]);
    const send = inSession(createA2aSendTool({ stateDir: alpha.dir, env }), root);
    const status = inSession(createA2aStatusTool({ stateDir: alpha.dir, env }), root);
    const sent = await send({ peer: 'reg', text: 'hello', idempotency_key: 'k7' });
    expect(sent.isError).toBe(true);
    expect(sent.content[0]!.text).toBe('peer-not-approved');
    await status({ agent: 'reg', idempotency_key: 'k7' });
    expect(fake.sends + fake.gets).toBe(0);
  });

  it('keeps one registry name at two addresses apart: the same key in two projects sends twice', async () => {
    const first = await startFake();
    const second = await startFake();
    writeRegistry(first, {}, join(root, 'a'));
    writeRegistry(second, {}, join(root, 'b'));
    const sendA = createA2aSendTool({ stateDir, env, cwd: join(root, 'a') });
    const sendB = createA2aSendTool({ stateDir, env, cwd: join(root, 'b') });
    expect((await sendA.handler({ peer: 'reg', text: 'hello', idempotency_key: 'k8' })).content[0]!.text).toBe('Task task-1 of "reg": accepted.');
    expect((await sendB.handler({ peer: 'reg', text: 'hello', idempotency_key: 'k8' })).content[0]!.text).toBe('Task task-1 of "reg": accepted.');
    expect(first.sends).toBe(1);
    expect(second.sends).toBe(1);
  });

  it('reads a key of a registry agent only at the address that sent it', async () => {
    const first = await startFake();
    const second = await startFake();
    writeRegistry(first, {}, join(root, 'a'));
    writeRegistry(second, {}, join(root, 'b'));
    const sent = await createA2aSendTool({ stateDir, env, cwd: join(root, 'a') }).handler({ peer: 'reg', text: 'hello', idempotency_key: 'k9' });
    expect(sent.isError).toBeFalsy();
    const other = { stateDir, env, cwd: join(root, 'b') };
    const status = await createA2aStatusTool(other).handler({ agent: 'reg', idempotency_key: 'k9' });
    const cancel = await createA2aCancelTool(other).handler({ agent: 'reg', idempotency_key: 'k9' });
    expect(status.content[0]!.text).toBe('not_found: no send was recorded under this key.');
    expect(cancel.content[0]!.text).toBe('not_found: no send was recorded under this key.');
    expect(second.sends + second.gets + second.cancels).toBe(0);
  });

  it('makes the messageId of a registry send depend on its state dir: two instances differ, a replay repeats its own', async () => {
    const fake = await startFake();
    fake.delayMs = 600;
    const card = { name: 'Reg', protocolVersion: '0.3.0', url: `${fake.baseUrl}/rpc`, capabilities: { idempotentMessageId: true } };
    writeRegistry(fake, { timeout: 0.2, agent_card_json: card });
    const instanceA = createA2aSendTool({ stateDir: join(root, 'a'), env, cwd: root });
    const instanceB = createA2aSendTool({ stateDir: join(root, 'b'), env, cwd: root });
    const message = { peer: 'reg', text: 'hello', idempotency_key: 'k10' };
    expect((await instanceA.handler(message)).content[0]!.text).toBe('Task (none) of "reg": outcome_unknown.');
    fake.delayMs = 0;
    expect((await instanceA.handler(message)).content[0]!.text).toBe('Task task-1 of "reg": accepted.');
    expect(fake.tasks.size).toBe(1);
    expect((await instanceB.handler(message)).content[0]!.text).toBe('Task task-2 of "reg": accepted.');
    expect(fake.tasks.size).toBe(2);
  });
});
