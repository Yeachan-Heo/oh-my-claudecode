import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type SharedChild, type SharedSessionStreams, SharedMcpServer } from '../server.js';

const MiB = 1024 * 1024;
const MINUTE = 60 * 1000;

/** One JSON-RPC message as the test reads it. */
interface Msg {
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

const DEFAULT_INIT = {
  protocolVersion: LATEST_PROTOCOL_VERSION,
  capabilities: {
    tools: {},
    resources: { subscribe: true, listChanged: true },
    logging: {},
    tasks: {},
    experimental: {},
  },
  serverInfo: { name: 'fake', version: '1' },
};

/** Calls `onLine` for each complete newline-terminated line in the chunks it is given. */
function eachLine(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  let pending = '';
  return (chunk) => {
    pending += chunk.toString();
    for (let newline = pending.indexOf('\n'); newline !== -1; newline = pending.indexOf('\n')) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line !== '') onLine(line);
    }
  };
}

async function tick(times = 3): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitUntil<T>(check: () => T | undefined): Promise<T> {
  for (let i = 0; i < 2000; i++) {
    const found = check();
    if (found !== undefined) return found;
    await tick(1);
  }
  throw new Error('condition not met');
}

function textOf(msg: Msg): string {
  return String((msg.result as { content: { text: string }[] }).content[0]?.text);
}

function tokenOf(msg: Msg): unknown {
  return (msg.params?._meta as { progressToken?: unknown } | undefined)?.progressToken;
}

function echo(id: number, text: string): object {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'echo', arguments: { text } } };
}

function slow(id: number, progressToken?: string): object {
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'slow', arguments: {}, ...(progressToken === undefined ? {} : { _meta: { progressToken } }) },
  };
}

/**
 * A stdio MCP server stand-in. It answers initialize, tools/list and an `echo` tool. A `slow` call is held until the test
 * answers it through `reply`. `die` simulates the process ending, and `silent` stops every answer.
 */
class FakeChild extends EventEmitter implements SharedChild {
  readonly pid: number;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** Every message the server sent to this child. */
  readonly received: Msg[] = [];
  /** `slow` calls, which the test answers itself. */
  readonly held: Array<Msg & { id: number | string }> = [];
  protocolVersion: string = LATEST_PROTOCOL_VERSION;
  silent = false;
  exited = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
    this.stdin.on('data', eachLine((line) => this.handle(JSON.parse(line) as Msg)));
  }

  reply(id: number | string, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  /** Writes any message to the server, as the child would. */
  say(message: object): void {
    this.write(message);
  }

  die(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.stdout.end();
    this.emit('exit', code, signal);
  }

  kill(): boolean {
    if (this.exited) return false;
    this.die(null, 'SIGTERM');
    return true;
  }

  private handle(msg: Msg): void {
    this.received.push(msg);
    const id = msg.id;
    if (this.silent || msg.method === undefined || id === undefined || id === null) return;
    if (msg.method === 'initialize') this.reply(id, { ...DEFAULT_INIT, protocolVersion: this.protocolVersion });
    else if (msg.method === 'tools/list') this.reply(id, { tools: [] });
    else if (msg.method === 'tools/call') this.call(id, msg);
    else this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }

  private call(id: number | string, msg: Msg): void {
    if (msg.params?.name === 'slow') {
      this.held.push({ ...msg, id });
      return;
    }
    const text = String((msg.params?.arguments as { text?: unknown } | undefined)?.text);
    this.reply(id, { content: [{ type: 'text', text }] });
  }

  private write(message: object): void {
    if (!this.exited) this.stdout.write(`${JSON.stringify(message)}\n`);
  }
}

/** Sessions the server consumes, in the order they were added. */
class SessionQueue implements AsyncIterable<SharedSessionStreams> {
  private readonly items: SharedSessionStreams[] = [];
  private wake: (() => void) | undefined;

  add(streams: SharedSessionStreams): void {
    this.items.push(streams);
    this.wake?.();
    this.wake = undefined;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SharedSessionStreams> {
    for (;;) {
      const next = this.items.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}

/** A client session: writes requests to `input`, reads everything the server sends on `output`. */
class Client {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly received: Msg[] = [];

  constructor(queue: SessionQueue) {
    this.output.on('data', eachLine((line) => this.received.push(JSON.parse(line) as Msg)));
    queue.add({ input: this.input, output: this.output });
  }

  send(message: object): void {
    this.input.write(`${JSON.stringify(message)}\n`);
  }

  waitFor(match: (msg: Msg) => boolean): Promise<Msg> {
    return waitUntil(() => this.received.find(match));
  }
}

interface Harness {
  readonly server: SharedMcpServer;
  readonly children: FakeChild[];
  readonly done: Promise<void>;
  readonly logPath: string;
  connect(): Client;
  /** Waits until the child at `index` has finished its initialize handshake. */
  ready(index: number): Promise<FakeChild>;
}

let dir = '';
let open: Harness[] = [];

function harness(options: { configure?: (child: FakeChild, index: number) => void } = {}): Harness {
  const queue = new SessionQueue();
  const children: FakeChild[] = [];
  const logPath = join(dir, 'linear.log');
  const server = new SharedMcpServer({
    name: 'linear',
    sessions: queue,
    spawnChild: () => {
      const child = new FakeChild(children.length + 1);
      options.configure?.(child, children.length);
      children.push(child);
      return child;
    },
    logPath,
  });
  const done = server.run();
  done.catch(() => undefined);
  const h: Harness = {
    server,
    children,
    done,
    logPath,
    connect: () => new Client(queue),
    ready: (index) =>
      waitUntil(() => {
        const child = children[index];
        return child?.received.some((msg) => msg.method === 'notifications/initialized') ? child : undefined;
      }),
  };
  open.push(h);
  return h;
}

/** A session that has reached the server: its first request is answered, so it is attached before the test uses it. */
async function attached(h: Harness): Promise<Client> {
  const client = h.connect();
  client.send({ jsonrpc: '2.0', id: 0, method: 'tools/list' });
  await client.waitFor((msg) => msg.id === 0);
  return client;
}

describe('SharedMcpServer', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-shared-server-'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    for (const h of open) h.server.stop();
    open = [];
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('sessions that reuse the same request id each get their own answer', async () => {
    const h = harness();
    await h.ready(0);
    const a = h.connect();
    const b = h.connect();
    a.send(echo(1, 'from a'));
    b.send(echo(1, 'from b'));
    expect(textOf(await a.waitFor((msg) => msg.id === 1))).toBe('from a');
    expect(textOf(await b.waitFor((msg) => msg.id === 1))).toBe('from b');
    expect(a.received.filter((msg) => msg.id === 1)).toHaveLength(1);
  });

  it('the child initializes once; sessions get its version and a filtered capability set', async () => {
    const h = harness();
    const child = await h.ready(0);
    const a = h.connect();
    const b = h.connect();
    for (const client of [a, b]) {
      client.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      });
    }
    const reply = await b.waitFor((msg) => msg.id === 1);
    expect(reply.result).toEqual({
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: { tools: {}, resources: { listChanged: true } },
      serverInfo: { name: 'fake', version: '1' },
    });
    expect(child.received.filter((msg) => msg.method === 'initialize')).toEqual([
      expect.objectContaining({
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'omc-mcp-shared', version: '1' } },
      }),
    ]);
    a.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await tick(5);
    expect(child.received.filter((msg) => msg.method === 'notifications/initialized')).toHaveLength(1);
  });

  it('a child that answers with an unsupported protocol version fails the start', async () => {
    const h = harness({
      configure: (child) => {
        child.protocolVersion = '1999-01-01';
      },
    });
    await expect(h.done).rejects.toThrow('protocol version 1999-01-01');
    expect(h.children).toHaveLength(1);
    expect(h.children[0]?.exited).toBe(true);
  });

  it('a request from the child to a client is refused with -32601', async () => {
    const h = harness();
    const child = await h.ready(0);
    child.say({ jsonrpc: '2.0', id: 's1', method: 'sampling/createMessage', params: {} });
    const refusal = await waitUntil(() => child.received.find((msg) => msg.id === 's1' && msg.error !== undefined));
    expect(refusal.error?.code).toBe(-32601);
  });

  it('progress reaches the call owner under its own token; cancellation reaches the child under the child id', async () => {
    const h = harness();
    const child = await h.ready(0);
    const a = h.connect();
    const b = h.connect();
    a.send(slow(7, 'pa'));
    await waitUntil(() => (child.held.length === 1 ? true : undefined));
    b.send(slow(7, 'pb'));
    await waitUntil(() => (child.held.length === 2 ? true : undefined));
    const [heldA, heldB] = child.held;
    if (heldA === undefined || heldB === undefined) throw new Error('two calls expected');
    expect(tokenOf(heldA)).not.toBe('pa');

    child.say({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: tokenOf(heldA), progress: 1, total: 2 } });
    const progress = await a.waitFor((msg) => msg.method === 'notifications/progress');
    expect(progress.params).toEqual({ progressToken: 'pa', progress: 1, total: 2 });
    await tick(5);
    expect(b.received.some((msg) => msg.method === 'notifications/progress')).toBe(false);

    a.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'user' } });
    const cancelled = await waitUntil(() => child.received.find((msg) => msg.method === 'notifications/cancelled'));
    expect(cancelled.params).toEqual({ requestId: heldA.id, reason: 'user' });

    child.reply(heldA.id, { content: [{ type: 'text', text: 'a done' }] });
    child.reply(heldB.id, { content: [{ type: 'text', text: 'b done' }] });
    expect(textOf(await a.waitFor((msg) => msg.id === 7))).toBe('a done');
    expect(textOf(await b.waitFor((msg) => msg.id === 7))).toBe('b done');
  });

  it('a session that disconnects cancels its calls at the child', async () => {
    const h = harness();
    const child = await h.ready(0);
    const a = await attached(h);
    a.send(slow(5));
    await waitUntil(() => (child.held.length === 1 ? true : undefined));
    a.input.end();
    const cancelled = await waitUntil(() => child.received.find((msg) => msg.method === 'notifications/cancelled'));
    expect(cancelled.params).toEqual({ requestId: child.held[0]?.id, reason: 'client disconnected' });
  });

  it('a child killed mid-call fails that call with -32001; the call is not sent again', async () => {
    const h = harness();
    const first = await h.ready(0);
    const a = await attached(h);
    a.send(slow(3));
    await waitUntil(() => (first.held.length === 1 ? true : undefined));
    first.die(null, 'SIGKILL');
    const lost = await a.waitFor((msg) => msg.id === 3);
    expect(lost.error).toEqual({
      code: -32001,
      message: 'The shared MCP server "linear" stopped during this call. The call may have taken effect, so it was not repeated.',
    });
    await h.ready(1);
    expect(await a.waitFor((msg) => msg.method === 'notifications/tools/list_changed')).toBeDefined();
    a.send(echo(4, 'after'));
    expect(textOf(await a.waitFor((msg) => msg.id === 4))).toBe('after');
    const slowCalls = h.children
      .flatMap((child) => child.received)
      .filter((msg) => msg.method === 'tools/call' && msg.params?.name === 'slow');
    expect(slowCalls).toHaveLength(1);
  });

  it('three exits within a minute pause restarts for a minute', async () => {
    const h = harness();
    await h.ready(0);
    const a = await attached(h);
    for (let index = 0; index < 3; index++) {
      h.children[index]?.die(1, null);
      if (index < 2) await h.ready(index + 1);
    }
    expect(h.children).toHaveLength(3);

    a.send(echo(1, 'refused'));
    const refused = await a.waitFor((msg) => msg.id === 1);
    expect(refused.error).toEqual({ code: -32001, message: `The shared MCP server "linear" keeps exiting. See ${h.logPath}.` });

    vi.advanceTimersByTime(MINUTE - 1000);
    a.send(echo(2, 'still refused'));
    expect((await a.waitFor((msg) => msg.id === 2)).error?.code).toBe(-32001);

    vi.advanceTimersByTime(1000);
    await h.ready(3);
    a.send(echo(3, 'restarted'));
    expect(textOf(await a.waitFor((msg) => msg.id === 3))).toBe('restarted');
    expect(h.children).toHaveLength(4);
  });

  it('exits more than a minute apart do not pause restarts', async () => {
    const h = harness();
    await h.ready(0);
    await attached(h);
    for (let index = 0; index < 3; index++) {
      h.children[index]?.die(1, null);
      await h.ready(index + 1);
      vi.advanceTimersByTime(MINUTE + 1000);
    }
    expect(h.children).toHaveLength(4);
  });

  it('a start that does not answer initialize within two minutes fails; a call queued for it runs on the next child', async () => {
    const h = harness({
      configure: (child, index) => {
        child.silent = index === 0;
      },
    });
    const a = h.connect();
    a.send(echo(1, 'late'));
    await tick(5);
    vi.advanceTimersByTime(2 * MINUTE);
    await h.ready(1);
    expect(textOf(await a.waitFor((msg) => msg.id === 1))).toBe('late');
    expect(h.children[0]?.received.some((msg) => msg.method === 'tools/call')).toBe(false);
  });

  it('server/discover is refused without reaching the child', async () => {
    const h = harness();
    const child = await h.ready(0);
    const a = await attached(h);
    a.send({ jsonrpc: '2.0', id: 9, method: 'server/discover', params: {} });
    expect((await a.waitFor((msg) => msg.id === 9)).error?.code).toBe(-32601);
    expect(child.received.some((msg) => msg.method === 'server/discover')).toBe(false);
  });

  it('a session line over 16 MiB is refused and closed; other sessions keep working', async () => {
    const h = harness();
    await h.ready(0);
    const a = await attached(h);
    const b = await attached(h);
    a.input.write('x'.repeat(16 * MiB + 1));
    const refused = await a.waitFor((msg) => msg.id === null);
    expect(refused.error?.code).toBe(-32600);
    b.send(echo(1, 'b still works'));
    expect(textOf(await b.waitFor((msg) => msg.id === 1))).toBe('b still works');
  });

  it('a child line over 16 MiB stops the child; the next child takes over', async () => {
    const h = harness();
    const first = await h.ready(0);
    await attached(h);
    first.stdout.write('y'.repeat(16 * MiB + 1));
    await h.ready(1);
    expect(first.exited).toBe(true);
    expect(h.children).toHaveLength(2);
  });

  it('a call with no answer fails after 30 minutes, and the child is told to cancel it', async () => {
    const h = harness();
    const child = await h.ready(0);
    const a = await attached(h);
    a.send(slow(11));
    await waitUntil(() => (child.held.length === 1 ? true : undefined));
    vi.advanceTimersByTime(30 * MINUTE - 1);
    await tick(3);
    expect(a.received.some((msg) => msg.id === 11)).toBe(false);
    vi.advanceTimersByTime(1);
    const failed = await a.waitFor((msg) => msg.id === 11);
    expect(failed.error).toEqual({ code: -32001, message: 'The shared MCP server "linear" did not answer within 30 minutes.' });
    const cancel = await waitUntil(() => child.received.find((msg) => msg.method === 'notifications/cancelled'));
    expect(cancel.params).toEqual({ requestId: child.held[0]?.id, reason: 'timed out' });
  });

  it('the server ends after ten minutes without a session', async () => {
    const h = harness();
    const child = await h.ready(0);
    let ended = false;
    h.done.then(() => {
      ended = true;
    });
    const a = await attached(h);
    a.input.end();
    await tick(3);
    vi.advanceTimersByTime(10 * MINUTE - 1);
    await tick(3);
    expect(ended).toBe(false);
    vi.advanceTimersByTime(1);
    await tick(3);
    expect(ended).toBe(true);
    expect(child.exited).toBe(true);
  });

  it('a session beyond 256 is refused', async () => {
    const h = harness();
    await h.ready(0);
    const clients = Array.from({ length: 256 }, () => h.connect());
    for (const client of clients) client.send({ jsonrpc: '2.0', id: 0, method: 'tools/list' });
    await Promise.all(clients.map((client) => client.waitFor((msg) => msg.id === 0)));
    const extra = h.connect();
    const refused = await extra.waitFor((msg) => msg.error !== undefined);
    expect(refused.error?.code).toBe(-32000);
  });

  it('a session line that is not JSON gets a parse error, and the session stays open', async () => {
    const h = harness();
    await h.ready(0);
    const a = await attached(h);
    a.input.write('{not json\n');
    expect((await a.waitFor((msg) => msg.error?.code === -32700)).id).toBeNull();
    a.send(echo(1, 'still open'));
    expect(textOf(await a.waitFor((msg) => msg.id === 1))).toBe('still open');
  });

  it('the log holds child stderr and lifecycle events only, and is private', async () => {
    const h = harness();
    const child = await h.ready(0);
    const a = await attached(h);
    child.stderr.write('child stderr line\n');
    a.send(echo(1, 'secret-argument'));
    await a.waitFor((msg) => msg.id === 1);
    await waitUntil(() => (readFileSync(h.logPath, 'utf8').includes('child stderr line') ? true : undefined));
    const text = readFileSync(h.logPath, 'utf8');
    expect(text).toContain('ready with protocol');
    expect(text).not.toContain('secret-argument');
    if (process.platform !== 'win32') expect(statSync(h.logPath).mode & 0o777).toBe(0o600);
  });

  it('the log is capped at 1 MiB', async () => {
    const h = harness();
    const child = await h.ready(0);
    const chunk = 'z'.repeat(64 * 1024);
    for (let i = 0; i < 40; i++) {
      child.stderr.write(chunk);
      await tick(1);
    }
    await tick(3);
    const size = statSync(h.logPath).size;
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(MiB);
  });
});
