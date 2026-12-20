import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
import type { CreateTaskParams } from '@modelcontextprotocol/server/ext/tasks';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { SessionResourceError } from '../session-resources.js';
import { FileTaskStore } from '../sdk2/task-store.js';
import { serveSdk2, type Sdk2ServerOptions } from '../sdk2/server.js';
import {
  callStandaloneTool,
  interruptPythonTask,
  listStandaloneTools,
  pythonTaskContext,
} from '../standalone-handlers.js';
import { buildAllTools, type ToolDef } from '../tool-registry.js';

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

/** Serves the options over fresh pipes; the server stops when the client ends its input. */
function serve(options: Sdk2ServerOptions): Pipes {
  const pipes: Pipes = { toServer: new PassThrough(), fromServer: new PassThrough() };
  serveSdk2(options, {
    transport: new StdioServerTransport(pipes.toServer, pipes.fromServer),
  });
  return pipes;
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

/** Writes a task file as an earlier server process left it. */
function writeTask(dir: string, taskId: string, fields: Record<string, unknown>): void {
  writeFileSync(
    join(dir, `${taskId}.json`),
    JSON.stringify({
      taskId,
      status: 'working',
      createdAt: Date.now(),
      lastUpdatedAt: Date.now(),
      ttlMs: null,
      ...fields,
    }),
  );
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
    await client.connect(new PipeClientTransport(legacy));
    const legacyTools = (await client.listTools()).tools;
    await client.close();

    const modern = serve(serverOptions());
    const modernClient = new ModernClient(modern);
    const listed = await modernClient.request('tools/list', { _meta: envelope() });
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(
      legacyTools.map((tool) => tool.name),
    );
    expect(listed.result.tools).toEqual(legacyTools);
    expect(listed.result.tools.length).toBeGreaterThan(0);
  });

  it('sends the same instructions bytes to a 2025-11-25 and a 2026-07-28 client', async () => {
    const legacy = serve(serverOptions());
    const client = new Client({ name: 'legacy-test-client', version: '1.0.0' });
    await client.connect(new PipeClientTransport(legacy));
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    await client.close();

    const modern = serve(serverOptions());
    const discovered = await new ModernClient(modern).request('server/discover', { _meta: envelope() });
    expect(discovered.result.instructions).toBe(INSTRUCTIONS);
  });

  it('answers a 2026-07-28 python execute with a task that completes with its result', async () => {
    const stateDir = tempDir();
    const pipes = serve(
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
  });

  it('stops a running task with tasks/cancel and keeps the session usable', async () => {
    const stateDir = tempDir();
    const interrupts: Record<string, unknown>[] = [];
    let stopped: () => void = () => undefined;
    const interrupted = new Promise<void>((resolve) => {
      stopped = () => resolve();
    });
    const pipes = serve(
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
          interrupt: async (context) => {
            interrupts.push(context);
            stopped();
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
    await interrupted;
    expect(interrupts).toEqual([{ tool: 'python_repl', researchSessionID: 's1' }]);

    // A task that has completed is not interrupted by a later tasks/cancel.
    const done = await client.request('tools/call', {
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 's1', code: 'print(1)' },
      _meta: envelope(TASKS_CAPABILITY),
    });
    const doneId: string = done.result.taskId;
    await until(
      () => client.request('tasks/get', { taskId: doneId, _meta: envelope(TASKS_CAPABILITY) }),
      (response) => response.result?.status === 'completed',
    );
    await client.request('tasks/cancel', { taskId: doneId, _meta: envelope(TASKS_CAPABILITY) });
    expect(interrupts).toHaveLength(1);

    const next = await client.request('tools/call', {
      name: 'python_repl',
      arguments: { action: 'reset', researchSessionID: 's1' },
      _meta: envelope(TASKS_CAPABILITY),
    });
    expect(next.result.content[0].text).toBe('ran reset');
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
    await client.connect(new PipeClientTransport(legacy));
    const result = await client.callTool({
      name: 'python_repl',
      arguments: { action: 'execute', researchSessionID: 's1', code: 'print(7)' },
    });
    expect(result.content).toEqual([{ type: 'text', text: '7' }]);
    expect(result).not.toHaveProperty('taskId');
    await client.close();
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

  it('sends the python interrupt action for the session of the cancelled task', async () => {
    const calls: unknown[] = [];
    const tools = [
      {
        name: 'python_repl',
        description: 'test double',
        schema: {},
        handler: async (args: unknown) => {
          calls.push(args);
          return { content: [{ type: 'text' as const, text: 'interrupted' }] };
        },
      },
    ] as unknown as ToolDef[];
    await interruptPythonTask(tools, { tool: 'python_repl', researchSessionID: 's1' });
    expect(calls).toEqual([{ action: 'interrupt', researchSessionID: 's1' }]);
  });

  it('settles a task whose pid is the pid of the new server as failed', async () => {
    const dir = tempDir();
    writeTask(dir, 'own-pid', { pid: process.pid });
    const task = await new FileTaskStore({ dir }).get('own-pid');
    expect(task?.status).toBe('failed');
  });

  it('keeps a task whose owner is alive, and settles one whose owner started at another time', async () => {
    const dir = tempDir();
    // The parent process is alive. A record with another start time came from a process that has since gone.
    writeTask(dir, 'owner-restarted', { pid: process.ppid, pidStart: 'not-the-start-time-of-the-parent' });
    writeTask(dir, 'owner-unknown-start', { pid: process.ppid });
    const store = new FileTaskStore({ dir });
    expect((await store.get('owner-restarted'))?.status).toBe('failed');
    expect((await store.get('owner-unknown-start'))?.status).toBe('working');
  });

  it('gives a task without a ttl the default ttl of 24 hours', async () => {
    const created = await new FileTaskStore({ dir: tempDir() }).create({ ttlMs: null } as CreateTaskParams);
    expect(created.ttlMs).toBe(86_400_000);
  });

  it('removes a finished task past its ttl when the next server starts', async () => {
    const dir = tempDir();
    writeTask(dir, 'expired-done', {
      status: 'completed',
      createdAt: Date.now() - 2 * 86_400_000,
      ttlMs: 86_400_000,
    });
    new FileTaskStore({ dir });
    expect(existsSync(join(dir, 'expired-done.json'))).toBe(false);
  });

  it('does not expire a task that is still working', async () => {
    const dir = tempDir();
    writeTask(dir, 'old-working', { pid: process.ppid, createdAt: Date.now() - 2 * 86_400_000, ttlMs: 1000 });
    expect((await new FileTaskStore({ dir }).get('old-working'))?.status).toBe('working');
  });

  it('writes task files readable by the owner only', async () => {
    const dir = tempDir();
    const created = await new FileTaskStore({ dir }).create({ ttlMs: null } as CreateTaskParams);
    expect(statSync(join(dir, `${created.taskId}.json`)).mode & 0o777).toBe(0o600);
  });

  it('lists and reads session resources on the 2026-07-28 path, and maps an unknown resource to InvalidParams', async () => {
    const pipes = serve(
      serverOptions({
        sessionResources: {
          list: async () => [{ uri: 'omc://session/s1', name: 's1' }],
          read: async (uri) => {
            if (uri !== 'omc://session/s1') throw new SessionResourceError(`unknown resource: ${uri}`);
            return 'transcript';
          },
        },
      }),
    );
    const client = new ModernClient(pipes);
    const listed = await client.request('resources/list', { _meta: envelope() });
    expect(listed.result.resources).toEqual([{ uri: 'omc://session/s1', name: 's1' }]);
    const read = await client.request('resources/read', { uri: 'omc://session/s1', _meta: envelope() });
    expect(read.result.contents).toEqual([{ uri: 'omc://session/s1', mimeType: 'text/plain', text: 'transcript' }]);
    const unknown = await client.request('resources/read', { uri: 'omc://session/none', _meta: envelope() });
    expect(unknown.error).toMatchObject({ code: -32602 });
  });
});
