import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import { TASKS_EXTENSION_ID } from '@modelcontextprotocol/server/ext/tasks';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { FileTaskStore } from '../sdk2/task-store.js';
import { serveSdk2, type Sdk2Connection, type Sdk2ServerOptions } from '../sdk2/server.js';
import {
  callStandaloneTool,
  listStandaloneTools,
  pythonTaskContext,
} from '../standalone-handlers.js';
import { buildAllTools } from '../tool-registry.js';

const MODERN_REVISION = '2026-07-28';
const INSTRUCTIONS = 'Test instructions: ssh tools are opt-in.';
const TASKS_CAPABILITY = { [TASKS_EXTENSION_ID]: {} };

interface Pipes {
  toServer: PassThrough;
  fromServer: PassThrough;
}

const cleanup: string[] = [];

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-sdk2-'));
  cleanup.push(dir);
  return dir;
}

function serverOptions(overrides: Partial<Sdk2ServerOptions> = {}): Sdk2ServerOptions {
  const tools = buildAllTools({});
  return {
    name: 't',
    version: '1.0.0',
    instructions: INSTRUCTIONS,
    toolListChanged: false,
    listTools: () => listStandaloneTools(tools),
    callTool: (name, args) => callStandaloneTool(tools, name, args),
    ...overrides,
  };
}

function serve(options: Sdk2ServerOptions): { pipes: Pipes; connection: Sdk2Connection } {
  const pipes: Pipes = { toServer: new PassThrough(), fromServer: new PassThrough() };
  const connection = serveSdk2(options, {
    transport: new StdioServerTransport(pipes.toServer, pipes.fromServer),
  });
  return { pipes, connection };
}

/** A 2025-era client: the SDK 1.x client over the same newline-delimited JSON pipes. */
class PipeClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly pipes: Pipes;

  constructor(pipes: Pipes) {
    this.pipes = pipes;
  }

  async start(): Promise<void> {
    createInterface({ input: this.pipes.fromServer }).on('line', (line) => {
      this.onmessage?.(JSON.parse(line) as JSONRPCMessage);
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.pipes.toServer.write(`${JSON.stringify(message)}\n`);
  }

  async close(): Promise<void> {
    this.pipes.toServer.end();
    this.onclose?.();
  }
}

/** A 2026-07-28 client: every request carries its own `_meta` envelope, no initialize. */
class ModernClient {
  private nextId = 1;
  private readonly pipes: Pipes;
  private readonly waiting = new Map<number, (message: { result?: any; error?: unknown }) => void>();

  constructor(pipes: Pipes) {
    this.pipes = pipes;
    createInterface({ input: pipes.fromServer }).on('line', (line) => {
      const message = JSON.parse(line) as { id?: number; result?: any; error?: unknown };
      if (typeof message.id !== 'number') return;
      const resolve = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      resolve?.(message);
    });
  }

  request(method: string, params: Record<string, unknown>): Promise<{ result?: any; error?: unknown }> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.pipes.toServer.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
}

function envelope(extensions?: Record<string, unknown>): Record<string, unknown> {
  return {
    [PROTOCOL_VERSION_META_KEY]: MODERN_REVISION,
    [CLIENT_CAPABILITIES_META_KEY]: extensions ? { extensions } : {},
    [CLIENT_INFO_META_KEY]: { name: 'modern-test-client', version: '1.0.0' },
  };
}

/** Repeats `attempt` until `done` holds, for at most about five seconds. */
async function until<T>(attempt: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let last = await attempt();
  for (let i = 0; i < 100 && !done(last); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    last = await attempt();
  }
  return last;
}

describe('standalone server on the SDK 2.x (OMC_MCP_SDK=2)', () => {
  it('lists the same tools, in the same order, to a 2025-11-25 and a 2026-07-28 client', async () => {
    const legacy = serve(serverOptions());
    const client = new Client({ name: 'legacy-test-client', version: '1.0.0' });
    await client.connect(new PipeClientTransport(legacy.pipes));
    const legacyTools = (await client.listTools()).tools;
    await client.close();
    await legacy.connection.close();

    const modern = serve(serverOptions());
    const modernClient = new ModernClient(modern.pipes);
    const listed = await modernClient.request('tools/list', { _meta: envelope() });
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(
      legacyTools.map((tool) => tool.name),
    );
    expect(listed.result.tools).toEqual(legacyTools);
    expect(listed.result.tools.length).toBeGreaterThan(0);
    await modern.connection.close();
  });

  it('sends the same instructions bytes to a 2025-11-25 and a 2026-07-28 client', async () => {
    const legacy = serve(serverOptions());
    const client = new Client({ name: 'legacy-test-client', version: '1.0.0' });
    await client.connect(new PipeClientTransport(legacy.pipes));
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    await client.close();
    await legacy.connection.close();

    const modern = serve(serverOptions());
    const discovered = await new ModernClient(modern.pipes).request('server/discover', { _meta: envelope() });
    expect(discovered.result.instructions).toBe(INSTRUCTIONS);
    await modern.connection.close();
  });

  it('answers a 2026-07-28 python execute with a task that completes with its result', async () => {
    const stateDir = tempDir();
    const { pipes, connection } = serve(
      serverOptions({
        callTool: async () => ({ content: [{ type: 'text', text: '7' }], isError: false }),
        tasks: { stateDir, taskContext: pythonTaskContext, interrupt: async () => undefined },
      }),
    );
    const client = new ModernClient(pipes);

    const started = Date.now();
    const created = await client.request('tools/call', {
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 's1', code: 'import time; time.sleep(2); print(7)' },
      _meta: envelope(TASKS_CAPABILITY),
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(created.result.resultType).toBe('task');
    const taskId: string = created.result.taskId;
    expect(taskId.length).toBeGreaterThan(0);

    const finished = await until(
      () => client.request('tasks/get', { taskId, _meta: envelope(TASKS_CAPABILITY) }),
      (response) => response.result?.status === 'completed',
    );
    expect(finished.result.status).toBe('completed');
    expect(finished.result.result.content[0].text).toBe('7');
    await connection.close();
  });

  it('stops a running task with tasks/cancel and keeps the session usable', async () => {
    const stateDir = tempDir();
    let interrupt: () => void = () => undefined;
    const interrupted = new Promise<void>((resolve) => {
      interrupt = () => resolve();
    });
    const { pipes, connection } = serve(
      serverOptions({
        callTool: async (_name, args) => {
          const action = (args as { action?: string }).action;
          if (action === 'execute') {
            await interrupted;
            return { content: [{ type: 'text', text: 'stopped' }], isError: true };
          }
          return { content: [{ type: 'text', text: `ran ${action}` }], isError: false };
        },
        tasks: {
          stateDir,
          taskContext: pythonTaskContext,
          interrupt: async () => {
            interrupt();
            return undefined;
          },
        },
      }),
    );
    const client = new ModernClient(pipes);
    const created = await client.request('tools/call', {
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 's1', code: 'while True: pass' },
      _meta: envelope(TASKS_CAPABILITY),
    });
    const taskId: string = created.result.taskId;

    const cancelled = await client.request('tasks/cancel', { taskId, _meta: envelope(TASKS_CAPABILITY) });
    expect(cancelled.result.resultType).toBe('complete');
    const state = await client.request('tasks/get', { taskId, _meta: envelope(TASKS_CAPABILITY) });
    expect(state.result.status).toBe('cancelled');

    const next = await client.request('tools/call', {
      name: 'python_repl',
      arguments: { action: 'reset', researchSessionID: 's1' },
      _meta: envelope(TASKS_CAPABILITY),
    });
    expect(next.result.content[0].text).toBe('ran reset');
    await connection.close();
  });

  it('returns a plain result, not a task, to a 2025-11-25 client calling the same tool', async () => {
    const stateDir = tempDir();
    const legacy = serve(
      serverOptions({
        callTool: async () => ({ content: [{ type: 'text', text: '7' }], isError: false }),
        tasks: { stateDir, taskContext: pythonTaskContext, interrupt: async () => undefined },
      }),
    );
    const client = new Client({ name: 'legacy-test-client', version: '1.0.0' });
    await client.connect(new PipeClientTransport(legacy.pipes));
    const result = await client.callTool({
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 's1', code: 'print(7)' },
    });
    expect(result.content).toEqual([{ type: 'text', text: '7' }]);
    expect(result).not.toHaveProperty('taskId');
    await client.close();
    await legacy.connection.close();
  });

  it('settles a task left working by a stopped server as failed', async () => {
    const dir = tempDir();
    const taskId = 'left-by-a-stopped-server';
    // The pid is above any real process id, so no process owns the task.
    writeFileSync(
      join(dir, `${taskId}.json`),
      JSON.stringify({
        taskId,
        status: 'working',
        createdAt: Date.now(),
        lastUpdatedAt: Date.now(),
        ttlMs: null,
        pid: 2147483646,
      }),
    );
    const store = new FileTaskStore({ dir });
    const task = await store.get(taskId);
    expect(task?.status).toBe('failed');
    expect(task).toMatchObject({
      error: { message: 'Server restarted while the task was running' },
    });
  });

  it('refuses a task id that is not a plain id, before any file is read', async () => {
    const store = new FileTaskStore({ dir: tempDir() });
    expect(await store.get('../outside')).toBeUndefined();
    expect(await store.cancel('a/b')).toBe(false);
  });
});
