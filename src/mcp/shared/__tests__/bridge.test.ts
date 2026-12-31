import { Duplex, PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect, type BridgeOptions } from '../bridge.js';
import { SharedMcpError } from '../host.js';

type JsonObject = Record<string, unknown>;

const NAME = 'linear';
const REPLAY_ID = 'omc-shared:replay-initialize';
/** MCP_TIMEOUT of 10 s less the 5 s margin. */
const SHORT_INITIALIZE_MS = 5_000;
const REQUEST_DEADLINE_MS = 31 * 60_000;

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
};
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };
const RESULT = { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'fake', version: '1' } };

const LOST = `The shared MCP server "${NAME}" stopped during this call. The call may have taken effect, so it was not repeated.`;
const STILL_STARTING = `The shared MCP server "${NAME}" is still starting. Reconnect it from /mcp in a moment.`;
const NOT_SENT = `The shared MCP server "${NAME}" could not be reached in time, so the request was not sent.`;
const NOT_ANSWERED = `The shared MCP server "${NAME}" did not answer in time. The call may have taken effect.`;

/** A stand-in for one connection to the shared process. It records the lines the bridge writes and answers when told to. */
interface FakeConnection {
  socket: Duplex;
  /** Every line the bridge wrote to this connection, parsed, in order. */
  sent: JsonObject[];
  /** Pushes one line from the shared process to the bridge. */
  reply: (message: JsonObject) => void;
  /** The connection breaks. */
  break: () => void;
}

function connection(): FakeConnection {
  const sent: JsonObject[] = [];
  const socket: Duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line !== '') sent.push(JSON.parse(line) as JsonObject);
      }
      callback();
    },
  });
  return {
    socket,
    sent,
    reply: (message) => {
      socket.push(`${JSON.stringify(message)}\n`);
    },
    break: () => {
      socket.destroy();
    },
  };
}

/** A refusal that arrives after a delay, so that the client's requests can be queued before it. */
class DelayedError {
  readonly error: Error;
  readonly afterMs: number;

  constructor(error: Error, afterMs: number) {
    this.error = error;
    this.afterMs = afterMs;
  }
}

/**
 * What each call to open does, in order. A Duplex is a connection, an Error is an immediate failed attempt, a DelayedError
 * is a failed attempt that comes later, 'starting' calls onStart and never settles (a process that is still starting),
 * and 'hang' never settles. The last step repeats.
 */
type Step = Duplex | Error | DelayedError | 'starting' | 'hang';

function scriptedOpen(...steps: Step[]): { open: BridgeOptions['open']; times: number[] } {
  const queue = [...steps];
  const times: number[] = [];
  const open: BridgeOptions['open'] = (onStart) => {
    times.push(Date.now());
    const step = queue.length > 1 ? queue.shift() : queue[0];
    if (step instanceof Duplex) return Promise.resolve(step);
    if (step instanceof Error) return Promise.reject(step);
    if (step instanceof DelayedError) {
      return new Promise<Duplex>((_resolve, reject) => {
        setTimeout(() => reject(step.error), step.afterMs);
      });
    }
    if (step === 'starting') onStart();
    return new Promise<Duplex>(() => undefined);
  };
  return { open, times };
}

interface Harness {
  /** Writes one client message to the bridge's stdin. */
  send: (message: JsonObject) => void;
  /** The client closes its stdin. */
  closeStdin: () => void;
  /** Every line the bridge wrote to the client, parsed, in order. */
  received: JsonObject[];
  /** How connect settled. Undefined while it runs; a rejection carries the error; a resolution is an empty object. */
  outcome: { error?: unknown } | undefined;
}

function startBridge(open: BridgeOptions['open'], env: NodeJS.ProcessEnv = {}): Harness {
  const input = new PassThrough();
  const received: JsonObject[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line !== '') received.push(JSON.parse(line) as JsonObject);
      }
      callback();
    },
  });
  const harness: Harness = {
    send: (message) => {
      input.write(`${JSON.stringify(message)}\n`);
    },
    closeStdin: () => {
      input.end();
    },
    received,
    outcome: undefined,
  };
  void connect({ name: NAME, input, output, open, env }).then(
    () => {
      harness.outcome = {};
    },
    (error: unknown) => {
      harness.outcome = { error };
    },
  );
  return harness;
}

/** Lets the stream events and promises of the last step run, then moves the fake clock forward. */
async function run(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function count(conn: FakeConnection, method: string): number {
  return conn.sent.filter((message) => message.method === method).length;
}

function errorAt(id: number | string, code: number, message: string): JsonObject {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Starts a bridge on these connections and completes the client's initialize and initialized on the first one. */
async function startInitialized(open: BridgeOptions['open'], first: FakeConnection, env?: NodeJS.ProcessEnv): Promise<Harness> {
  const bridge = startBridge(open, env);
  bridge.send(INITIALIZE);
  await run(0);
  first.reply({ jsonrpc: '2.0', id: 1, result: RESULT });
  bridge.send(INITIALIZED);
  await run(0);
  return bridge;
}

describe.skipIf(process.platform === 'win32')('bridge', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers server/discover with -32601 without sending it to the shared process', async () => {
    const conn = connection();
    const bridge = startBridge(scriptedOpen(conn.socket).open);
    await run(0);

    bridge.send({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} });
    await run(0);

    expect(bridge.received).toEqual([errorAt(1, -32601, 'Method not found')]);
    expect(conn.sent).toEqual([]);

    // The session goes on with the older negotiation: its initialize still reaches the shared process.
    bridge.send(INITIALIZE);
    await run(0);
    expect(conn.sent.map((message) => message.method)).toEqual(['initialize']);
  });

  it('answers the first initialize with the cause when no connection is made in time', async () => {
    const { open, times } = scriptedOpen(new Error('connect ECONNREFUSED'));
    const bridge = startBridge(open, { MCP_TIMEOUT: '10000' });
    bridge.send(INITIALIZE);

    await run(SHORT_INITIALIZE_MS - 1);
    expect(bridge.received).toEqual([]);

    await run(1);
    expect(bridge.received).toEqual([
      errorAt(1, -32000, `The shared MCP server "${NAME}" cannot be reached: connect ECONNREFUSED.`),
    ]);
    expect(bridge.outcome?.error).toBeInstanceOf(SharedMcpError);

    // The bridge has stopped: no further connection attempt follows.
    const attempts = times.length;
    await run(120_000);
    expect(times.length).toBe(attempts);
  });

  it('bounds the initialize by 25 seconds when MCP_TIMEOUT is not set', async () => {
    const { open } = scriptedOpen(new Error('connect ENOENT'));
    const bridge = startBridge(open, {});
    bridge.send(INITIALIZE);

    await run(24_999);
    expect(bridge.received).toEqual([]);

    await run(1);
    expect(bridge.received).toHaveLength(1);
  });

  it('says that the server is still starting when a start is under way and ends the bridge', async () => {
    const { open } = scriptedOpen('starting');
    const bridge = startBridge(open, { MCP_TIMEOUT: '10000' });
    bridge.send(INITIALIZE);

    await run(SHORT_INITIALIZE_MS);

    expect(bridge.received).toEqual([errorAt(1, -32000, STILL_STARTING)]);
    expect(bridge.outcome?.error).toBeInstanceOf(SharedMcpError);
  });

  it('says that the server is still starting when it accepted the connection and has not answered initialize', async () => {
    const conn = connection();
    const bridge = startBridge(scriptedOpen(conn.socket).open, { MCP_TIMEOUT: '10000' });
    bridge.send(INITIALIZE);
    await run(0);
    expect(count(conn, 'initialize')).toBe(1);

    await run(SHORT_INITIALIZE_MS);

    expect(bridge.received).toEqual([errorAt(1, -32000, STILL_STARTING)]);
  });

  it('does not say that the server is starting when no start is under way', async () => {
    const { open } = scriptedOpen(new Error('Timed out waiting for the lock'));
    const bridge = startBridge(open, { MCP_TIMEOUT: '10000' });
    bridge.send(INITIALIZE);

    await run(SHORT_INITIALIZE_MS);

    expect(bridge.received).toEqual([
      errorAt(1, -32000, `The shared MCP server "${NAME}" cannot be reached: Timed out waiting for the lock.`),
    ]);
  });

  it('ends the bridge at once on a permanent refusal', async () => {
    const refusal = 'The shared MCP process speaks another version. Run omc mcp shared restart linear.';
    const { open, times } = scriptedOpen(new DelayedError(new SharedMcpError(refusal), 10));
    const bridge = startBridge(open);
    bridge.send(INITIALIZE);

    await run(9);
    expect(bridge.received).toEqual([]);

    await run(1);
    expect(bridge.received).toEqual([errorAt(1, -32000, refusal)]);
    expect(bridge.outcome?.error).toBeInstanceOf(SharedMcpError);
    await run(60_000);
    expect(times).toHaveLength(1);
  });

  it('answers a write that breaks the connection with -32001 and does not repeat it', async () => {
    const first = connection();
    const second = connection();
    const { open } = scriptedOpen(first.socket, second.socket);
    const bridge = await startInitialized(open, first);

    bridge.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'count' } });
    await run(0);
    expect(count(first, 'tools/call')).toBe(1);

    first.break();
    await run(1_000);

    expect(bridge.received.at(-1)).toEqual(errorAt(2, -32001, LOST));
    // The new process first learns this client's session, then receives the client's notification.
    expect(second.sent[0]).toMatchObject({ id: REPLAY_ID, method: 'initialize' });
    second.reply({ jsonrpc: '2.0', id: REPLAY_ID, result: RESULT });
    await run(0);
    expect(second.sent.map((message) => message.method)).toEqual(['initialize', 'notifications/initialized']);
    expect(count(second, 'tools/call')).toBe(0);
  });

  it('repeats a read-only request once after the connection breaks, then reports the loss', async () => {
    const first = connection();
    const second = connection();
    const third = connection();
    const { open } = scriptedOpen(first.socket, second.socket, third.socket);
    const bridge = await startInitialized(open, first);

    bridge.send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    await run(0);
    first.break();
    await run(1_000);
    expect(count(second, 'tools/list')).toBe(0);
    second.reply({ jsonrpc: '2.0', id: REPLAY_ID, result: RESULT });
    await run(0);
    expect(count(second, 'tools/list')).toBe(1);

    // The repeat also breaks unanswered: this time the client hears about it.
    second.break();
    await run(1_000);

    expect(bridge.received.at(-1)).toEqual(errorAt(3, -32001, LOST));
    expect(count(first, 'tools/list')).toBe(1);
    expect(count(second, 'tools/list')).toBe(1);
    expect(count(third, 'tools/list')).toBe(0);
  });

  it('answers a repeated request that the new process answers', async () => {
    const first = connection();
    const second = connection();
    const { open } = scriptedOpen(first.socket, second.socket);
    const bridge = await startInitialized(open, first);

    bridge.send({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    await run(0);
    first.break();
    await run(1_000);
    second.reply({ jsonrpc: '2.0', id: REPLAY_ID, result: RESULT });
    await run(0);
    second.reply({ jsonrpc: '2.0', id: 3, result: { tools: [] } });
    await run(0);

    expect(bridge.received.at(-1)).toEqual({ jsonrpc: '2.0', id: 3, result: { tools: [] } });
  });

  it('holds a client request until the replayed initialize is answered', async () => {
    const first = connection();
    const second = connection();
    const { open } = scriptedOpen(first.socket, second.socket);
    const bridge = await startInitialized(open, first);

    first.break();
    await run(1_000);
    bridge.send({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} });
    await run(0);
    expect(second.sent.map((message) => message.id)).toEqual([REPLAY_ID]);

    second.reply({ jsonrpc: '2.0', id: REPLAY_ID, result: RESULT });
    await run(0);
    expect(second.sent).toEqual([
      expect.objectContaining({ id: REPLAY_ID }),
      INITIALIZED,
      expect.objectContaining({ id: 4 }),
    ]);
  });

  it('breaks a replay that never answers, so the client does not wait behind it', async () => {
    const first = connection();
    const second = connection();
    const third = connection();
    const { open } = scriptedOpen(first.socket, second.socket, third.socket);
    const bridge = await startInitialized(open, first, {});

    first.break();
    await run(1_000);
    expect(second.sent[0]).toMatchObject({ id: REPLAY_ID });

    await run(25_000);

    expect(second.socket.destroyed).toBe(true);
    expect(third.sent[0]).toMatchObject({ id: REPLAY_ID });
    expect(bridge.outcome).toBeUndefined();
  });

  it('retries a broken connection after 1, 2, 4 and 8 seconds, then every 15 seconds', async () => {
    const first = connection();
    const second = connection();
    const failure = new Error('connect ECONNREFUSED');
    const { open, times } = scriptedOpen(first.socket, failure, failure, failure, failure, failure, second.socket);
    await startInitialized(open, first);

    first.break();
    // The second connection succeeds at 30 s and its replay is never answered. The run stops there, before the replay's 25 s deadline.
    await run(30_000);

    const afterBreak = times.slice(1);
    expect(afterBreak.map((time) => time - afterBreak[0])).toEqual([0, 1_000, 3_000, 7_000, 15_000, 30_000]);
    expect(second.sent[0]).toMatchObject({ id: REPLAY_ID });
  });

  it('does not forward a refusal without an id to the client, and retries after 1 s, then after 2 s', async () => {
    const refusal = { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'too many sessions' } };
    const first = connection();
    const second = connection();
    const third = connection();
    const { open, times } = scriptedOpen(first.socket, second.socket, third.socket);
    const bridge = await startInitialized(open, first);
    const received = bridge.received.length;

    first.reply(refusal);
    await run(0);
    expect(bridge.received).toHaveLength(received);
    first.break();
    await run(0);

    await run(999);
    expect(times).toHaveLength(1);
    await run(1);
    expect(times).toHaveLength(2);

    second.reply(refusal);
    await run(0);
    second.break();
    await run(1_999);
    expect(times).toHaveLength(2);
    await run(1);
    expect(times).toHaveLength(3);
    await run(0);
    expect(third.sent[0]).toMatchObject({ id: REPLAY_ID });
    expect(bridge.received).toHaveLength(received);
    expect(bridge.outcome).toBeUndefined();
  });

  it('answers a queued request with an error when no connection is made in time', async () => {
    const first = connection();
    const { open } = scriptedOpen(first.socket, 'hang');
    const bridge = await startInitialized(open, first);

    first.break();
    await run(0);
    bridge.send({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });

    await run(REQUEST_DEADLINE_MS - 1);
    expect(bridge.received.at(-1)).toEqual({ jsonrpc: '2.0', id: 1, result: RESULT });

    await run(1);
    expect(bridge.received.at(-1)).toEqual(errorAt(5, -32000, NOT_SENT));
  });

  it('answers a sent request that gets no answer in time, and drops its late answer', async () => {
    const conn = connection();
    const bridge = await startInitialized(scriptedOpen(conn.socket).open, conn);

    bridge.send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'slow' } });
    await run(REQUEST_DEADLINE_MS - 1);
    expect(bridge.received.at(-1)).toEqual({ jsonrpc: '2.0', id: 1, result: RESULT });

    await run(1);
    expect(bridge.received.at(-1)).toEqual(errorAt(6, -32000, NOT_ANSWERED));
    const answered = bridge.received.length;

    conn.reply({ jsonrpc: '2.0', id: 6, result: { content: [] } });
    await run(0);
    expect(bridge.received).toHaveLength(answered);
    expect(count(conn, 'tools/call')).toBe(1);
  });

  it('ends a permanent refusal during reconnect and answers the queued request with its reason', async () => {
    const first = connection();
    const { open } = scriptedOpen(
      first.socket,
      new SharedMcpError('The shared MCP process speaks another version. Run omc mcp shared restart linear.'),
    );
    const bridge = await startInitialized(open, first);

    bridge.send({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} });
    await run(0);
    first.break();
    await run(0);

    expect(bridge.received.at(-1)).toEqual(
      errorAt(8, -32000, 'The shared MCP process speaks another version. Run omc mcp shared restart linear.'),
    );
    expect(bridge.outcome?.error).toBeInstanceOf(SharedMcpError);
  });

  it('ends silently when the client closes stdin, with a request still in flight', async () => {
    const conn = connection();
    const bridge = await startInitialized(scriptedOpen(conn.socket).open, conn);

    bridge.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'slow' } });
    await run(0);
    const before = bridge.received.length;

    bridge.closeStdin();
    await run(REQUEST_DEADLINE_MS + 1_000);

    expect(bridge.received).toHaveLength(before);
    expect(bridge.outcome).toEqual({});
    expect(conn.socket.destroyed).toBe(true);
  });

  it('forwards a cancellation of a sent request and releases it: no timeout fires and a late answer is dropped', async () => {
    const conn = connection();
    const bridge = await startInitialized(scriptedOpen(conn.socket).open, conn);

    bridge.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'slow' } });
    await run(0);
    expect(count(conn, 'tools/call')).toBe(1);

    bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } });
    await run(0);
    expect(conn.sent.at(-1)).toEqual({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9 } });

    const before = bridge.received.length;
    conn.reply({ jsonrpc: '2.0', id: 9, result: { content: [] } });
    await run(REQUEST_DEADLINE_MS + 1_000);
    expect(bridge.received).toHaveLength(before);
    expect(count(conn, 'tools/call')).toBe(1);
  });

  it('neither answers nor repeats a cancelled request when the connection breaks', async () => {
    const first = connection();
    const second = connection();
    const { open } = scriptedOpen(first.socket, second.socket);
    const bridge = await startInitialized(open, first);

    bridge.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'slow' } });
    await run(0);
    bridge.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } });
    await run(0);
    const before = bridge.received.length;

    first.break();
    await run(1_000);
    expect(bridge.received).toHaveLength(before);
    expect(count(first, 'tools/call')).toBe(1);
    expect(count(second, 'tools/call')).toBe(0);
  });

  it('repeats a broken first initialize once and keeps its deadline', async () => {
    const first = connection();
    const second = connection();
    const { open } = scriptedOpen(first.socket, second.socket);
    const bridge = startBridge(open, { MCP_TIMEOUT: '10000' });
    bridge.send(INITIALIZE);
    await run(0);
    expect(count(first, 'initialize')).toBe(1);

    first.break();
    await run(1_000);
    expect(count(second, 'initialize')).toBe(1);
    expect(second.sent[0]).toEqual(INITIALIZE);
    expect(bridge.received).toEqual([]);

    // The deadline counts from the client's request, so the repeat gets until then and no longer.
    await run(SHORT_INITIALIZE_MS - 1_000);
    expect(bridge.received).toEqual([errorAt(1, -32000, STILL_STARTING)]);
  });

  it('answers a broken first initialize with -32001 when its repeat breaks too, and repeats it no further', async () => {
    const first = connection();
    const second = connection();
    const third = connection();
    const { open } = scriptedOpen(first.socket, second.socket, third.socket);
    const bridge = startBridge(open, { MCP_TIMEOUT: '10000' });
    bridge.send(INITIALIZE);
    await run(0);

    first.break();
    await run(1_000);
    second.break();
    await run(1_000);

    expect(bridge.received).toEqual([errorAt(1, -32001, LOST)]);
    expect(count(third, 'initialize')).toBe(0);
  });
});
