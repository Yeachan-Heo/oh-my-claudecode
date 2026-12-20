import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import {
  LSP_DAEMON_MAX_LINE_LENGTH,
  LSP_DAEMON_PROTOCOL_VERSION,
  LineReader,
  encodeMessage,
  parseResponse,
  type LspToolResult,
} from '../protocol.js';
import { LspDaemonConnection, LspDaemonUnavailableError } from '../client.js';
import { LSP_DAEMON_IDLE_MS, startLspDaemonServer, type LspDaemonServer, type LspDaemonTool } from '../server.js';

type LspDaemonPaths = { dir: string; socketPath: string; pidPath: string };

const SAVED_ENV = { ...process.env };

let scratch: string;
const servers: LspDaemonServer[] = [];
const connections: LspDaemonConnection[] = [];

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in SAVED_ENV)) delete process.env[key];
  }
  Object.assign(process.env, SAVED_ENV);
}

// Polls with setImmediate only, so it keeps working while setTimeout is faked.
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met within 5 s');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function pathsIn(name: string): LspDaemonPaths {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, socketPath: path.join(dir, 'd.sock'), pidPath: path.join(dir, 'd.pid') };
}

// A raw test server. Its connections are read (a paused socket would never see the client close) and dropped by stop(), so
// stop() does not wait for a peer that has gone away.
async function listenWith(socketPath: string, onConnection: (socket: net.Socket) => void): Promise<() => Promise<void>> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
}

function hoverTool(onStart?: () => void): LspDaemonTool {
  let started = false;
  return {
    name: 'lsp_hover',
    handler: async (args: Record<string, unknown>): Promise<LspToolResult> => {
      if (!started) {
        started = true;
        onStart?.();
      }
      return { content: [{ type: 'text', text: `hover ${String(args.file)}` }] };
    },
  };
}

async function serve(
  paths: LspDaemonPaths,
  tools: LspDaemonTool[],
  onExit?: () => void | Promise<void>,
): Promise<LspDaemonServer> {
  const server = await startLspDaemonServer({ socketPath: paths.socketPath, pidPath: paths.pidPath, tools, onExit });
  servers.push(server);
  return server;
}

async function connect(paths: LspDaemonPaths): Promise<LspDaemonConnection> {
  const connection = await LspDaemonConnection.attach(paths.socketPath);
  connections.push(connection);
  return connection;
}

interface RawPeer {
  socket: net.Socket;
  send(message: Record<string, unknown>): void;
  next(): Promise<Record<string, unknown>>;
}

// Speaks the wire protocol with plain JSON lines, so a test sees every line the daemon writes, including lines a client would drop.
async function rawConnect(socketPath: string): Promise<RawPeer> {
  const socket = net.createConnection({ path: socketPath });
  socket.on('error', () => undefined);
  const reader = new LineReader();
  const lines: string[] = [];
  socket.on('data', (chunk: Buffer) => {
    lines.push(...reader.push(chunk));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  return {
    socket,
    send: (message) => {
      socket.write(JSON.stringify(message) + '\n');
    },
    next: async () => {
      await until(() => lines.length > 0);
      return JSON.parse(lines.shift() as string) as Record<string, unknown>;
    },
  };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-daemon-'));
  fs.chmodSync(scratch, 0o700);
  process.env.XDG_RUNTIME_DIR = scratch;
});

afterEach(async () => {
  vi.useRealTimers();
  for (const connection of connections.splice(0)) connection.close();
  for (const server of servers.splice(0)) await server.close();
  restoreEnv();
  vi.resetModules();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('LSP daemon server and client', () => {
  it('two clients share one language server start', async () => {
    const paths = pathsIn('shared');
    let starts = 0;
    await serve(paths, [hoverTool(() => { starts += 1; })]);
    const first = await connect(paths);
    const second = await connect(paths);

    const args = { file: '/work/a.ts', line: 1, character: 0 };
    const a = await first.call('lsp_hover', args, { cwd: '/work' });
    const b = await second.call('lsp_hover', args, { cwd: '/work' });

    expect(a.content[0].text).toBe(b.content[0].text);
    expect(starts).toBe(1);
  });

  it('resolves relative file arguments against the client working directory', async () => {
    const paths = pathsIn('cwd');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);

    const result = await connection.call('lsp_hover', { file: 'rel.ts' }, { cwd: '/work' });

    expect(result.content[0].text).toBe(`hover ${path.resolve('/work', 'rel.ts')}`);
  });

  it('cancel rejects the pending call with cancelled', async () => {
    const paths = pathsIn('cancel');
    const hanging: LspDaemonTool = {
      name: 'lsp_hover',
      handler: () => new Promise<LspToolResult>(() => undefined),
    };
    await serve(paths, [hanging]);
    const connection = await connect(paths);
    const controller = new AbortController();

    const pending = connection.call('lsp_hover', {}, { cwd: '/work', signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toThrow('cancelled');
  });

  it('an already-aborted signal rejects locally without running the tool or breaking the connection', async () => {
    const paths = pathsIn('pre-aborted');
    let calls = 0;
    await serve(paths, [
      {
        name: 'lsp_hover',
        handler: async (args: Record<string, unknown>): Promise<LspToolResult> => {
          calls += 1;
          return { content: [{ type: 'text', text: `hover ${String(args.file)}` }] };
        },
      },
    ]);
    const connection = await connect(paths);
    const controller = new AbortController();
    controller.abort();

    const error = await connection
      .call('lsp_hover', { file: 'a.ts' }, { cwd: '/work', signal: controller.signal })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(LspDaemonUnavailableError);
    expect((error as Error).message).toBe('LSP call lsp_hover cancelled');
    expect(calls).toBe(0);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
    expect(calls).toBe(1);
  });

  it('a call past its timeout is cancelled with a timeout error', async () => {
    const paths = pathsIn('timeout');
    const hanging: LspDaemonTool = {
      name: 'lsp_hover',
      handler: () => new Promise<LspToolResult>(() => undefined),
    };
    await serve(paths, [hanging]);
    const connection = await connect(paths);

    await expect(connection.call('lsp_hover', {}, { cwd: '/work', timeoutMs: 50 })).rejects.toThrow(
      'timed out after 50 ms',
    );
  });

  it('an unknown tool name is an error response', async () => {
    const paths = pathsIn('unknown');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);

    await expect(connection.call('nope', {}, { cwd: '/work' })).rejects.toThrow('Unknown LSP tool: nope');
  });

  it('the daemon exits 30 minutes after the last lease closes and removes its socket', async () => {
    const paths = pathsIn('idle-exit');
    const onExit = vi.fn();
    const server = await serve(paths, [hoverTool()], onExit);
    expect(LSP_DAEMON_IDLE_MS).toBe(30 * 60 * 1000);
    const lease = await connect(paths);
    await until(() => server.leaseCount() === 1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    lease.close();
    await until(() => server.leaseCount() === 0);

    vi.advanceTimersByTime(LSP_DAEMON_IDLE_MS - 1);
    expect(onExit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    await until(() => onExit.mock.calls.length === 1);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
  });

  it('the daemon keeps running past 30 minutes while one lease is open', async () => {
    const paths = pathsIn('held');
    const onExit = vi.fn();
    // The clock is faked before the daemon starts, so its first idle timer is a fake one too. An attach that did not clear
    // that timer would fire during the advance below and stop the daemon.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const server = await serve(paths, [hoverTool()], onExit);
    await connect(paths);
    await until(() => server.leaseCount() === 1);

    vi.advanceTimersByTime(LSP_DAEMON_IDLE_MS + 60_000);
    // A stop would run after the timer callback, through socket close events: let those events run before the check.
    for (let tick = 0; tick < 50; tick++) await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onExit).not.toHaveBeenCalled();
    expect(server.leaseCount()).toBe(1);
  });

  it('concurrent close calls wait for the same shutdown and onExit', async () => {
    const paths = pathsIn('close-shared');
    let releaseExit!: () => void;
    const exitGate = new Promise<void>((resolve) => {
      releaseExit = resolve;
    });
    const onExit = vi.fn(async () => {
      await exitGate;
    });
    const server = await serve(paths, [hoverTool()], onExit);

    const first = server.close();
    const second = server.close();
    let secondDone = false;
    void second.then(() => {
      secondDone = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(secondDone).toBe(false);
    releaseExit();
    await Promise.all([first, second]);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('concurrent close calls observe the same onExit rejection', async () => {
    const paths = pathsIn('close-rejects');
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let rejectExit!: (error: Error) => void;
    const server = await startLspDaemonServer({
      socketPath: paths.socketPath,
      pidPath: paths.pidPath,
      tools: [hoverTool()],
      onExit: () =>
        new Promise<void>((_, reject) => {
          rejectExit = reject;
          markStarted();
        }),
    });

    const first = server.close();
    const second = server.close();
    await started;
    const results = Promise.all([
      first.then(() => 'resolved', (error: unknown) => (error as Error).message),
      second.then(() => 'resolved', (error: unknown) => (error as Error).message),
    ]);
    rejectExit(new Error('onExit failed'));
    await expect(results).resolves.toEqual(['onExit failed', 'onExit failed']);
  });

  it('a result that arrives after cancel is not delivered, and the connection stays usable', async () => {
    const paths = pathsIn('late-result');
    const held: { release?: (result: LspToolResult) => void } = {};
    const slow: LspDaemonTool = {
      name: 'lsp_slow',
      handler: () => new Promise<LspToolResult>((resolve) => {
        held.release = resolve;
      }),
    };
    await serve(paths, [slow, hoverTool()]);
    const raw = await rawConnect(paths.socketPath);
    raw.send({ id: 'attach-1', method: 'attach' });
    expect((await raw.next()).id).toBe('attach-1');

    raw.send({ id: 'slow-1', method: 'call', tool: 'lsp_slow', args: {} });
    await until(() => held.release !== undefined);
    raw.send({ id: 'slow-1', method: 'cancel' });
    // The daemon reads its input in order, so this reply proves the cancel was handled before the slow tool finishes.
    raw.send({ id: 'hover-0', method: 'call', tool: 'lsp_hover', args: { file: '/work/a.ts' } });
    expect((await raw.next()).id).toBe('hover-0');

    held.release?.({ content: [{ type: 'text', text: 'late' }] });
    raw.send({ id: 'hover-1', method: 'call', tool: 'lsp_hover', args: { file: '/work/a.ts' } });

    // A delivered late result would arrive before this reply.
    expect(await raw.next()).toEqual({
      id: 'hover-1',
      result: { content: [{ type: 'text', text: 'hover /work/a.ts' }] },
    });
    raw.socket.destroy();
  });

  it('a daemon that goes away during a call rejects the call as unavailable', async () => {
    const paths = pathsIn('dropped');
    const hanging: LspDaemonTool = {
      name: 'lsp_hover',
      handler: () => new Promise<LspToolResult>(() => undefined),
    };
    const server = await serve(paths, [hanging]);
    const connection = await connect(paths);
    const pending = connection.call('lsp_hover', {}, { cwd: '/work' });

    await server.close();

    await expect(pending).rejects.toBeInstanceOf(LspDaemonUnavailableError);
  });

  it('closing the connection destroys the socket even when the daemon keeps its side open', async () => {
    const paths = pathsIn('close-destroys');
    const peerSockets = new Set<net.Socket>();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      peerSockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => peerSockets.delete(socket));
      const reader = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: unknown; method?: unknown };
          if (request.method === 'attach' && typeof request.id === 'string') {
            socket.write(
              encodeMessage({
                id: request.id,
                result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.socketPath, resolve));
    try {
      const connection = await connect(paths);
      const clientSocket = (connection as unknown as { socket: net.Socket }).socket;
      connection.close();

      expect(connection.isClosed).toBe(true);
      expect(clientSocket.destroyed).toBe(true);
    } finally {
      for (const socket of peerSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a call before attach is answered with an error and the tool does not run', async () => {
    const paths = pathsIn('unattached');
    let ran = false;
    await serve(paths, [
      {
        name: 'lsp_hover',
        handler: async () => {
          ran = true;
          return { content: [] };
        },
      },
    ]);
    const raw = await rawConnect(paths.socketPath);

    raw.send({ id: 'call-1', method: 'call', tool: 'lsp_hover', args: {} });

    expect(await raw.next()).toEqual({ id: 'call-1', error: 'attach before calling a tool' });
    expect(ran).toBe(false);
    raw.socket.destroy();
  });

  it('a message longer than the line limit closes the connection', async () => {
    const paths = pathsIn('oversized');
    await serve(paths, [hoverTool()]);
    const raw = await rawConnect(paths.socketPath);
    const closed = new Promise<void>((resolve) => raw.socket.once('close', () => resolve()));

    raw.socket.write(Buffer.alloc(LSP_DAEMON_MAX_LINE_LENGTH + 1, 'a'));

    await closed;
  }, 30_000);

  it('a tool result that cannot be encoded is answered with an error, and the connection stays usable', async () => {
    const paths = pathsIn('unencodable');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await serve(paths, [
      { name: 'lsp_circular', handler: async () => circular as unknown as LspToolResult },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    await expect(connection.call('lsp_circular', {}, { cwd: '/work', timeoutMs: 2_000 })).rejects.toThrow(
      'cannot be encoded',
    );
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('a tool that returns no result is answered with an error, and the connection stays usable', async () => {
    const paths = pathsIn('no-result');
    await serve(paths, [
      { name: 'lsp_nothing', handler: async () => undefined as unknown as LspToolResult },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    await expect(connection.call('lsp_nothing', {}, { cwd: '/work', timeoutMs: 2_000 })).rejects.toThrow(
      'returned no result',
    );
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it.each([
    ['null-prototype object', () => Object.create(null) as object],
    ['object with null toString', () => ({ toString: null })],
  ])('a tool rejecting with a non-stringifiable %s is answered as an error', async (_name, makeError) => {
    const paths = pathsIn('non-stringifiable-error');
    await serve(paths, [
      {
        name: 'lsp_bad_rejection',
        handler: async (): Promise<LspToolResult> => {
          throw makeError();
        },
      },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    const [failed, good] = await Promise.allSettled([
      connection.call('lsp_bad_rejection', {}, { cwd: '/work', timeoutMs: 2_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' }),
    ]);

    expect(failed.status).toBe('rejected');
    if (failed.status === 'rejected') {
      expect((failed.reason as Error).message).toBe('Unknown error');
    }
    expect(good).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: 'hover /work/a.ts' }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('a tool result that JSON omits is answered with an error, and the connection stays usable', async () => {
    const paths = pathsIn('omitted-result');
    const omitted = { toJSON: () => undefined } as unknown as LspToolResult;
    await serve(paths, [
      { name: 'lsp_omitted', handler: async () => omitted },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    await expect(connection.call('lsp_omitted', {}, { cwd: '/work', timeoutMs: 2_000 })).rejects.toThrow(
      'cannot be encoded',
    );
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('an oversized serialization error is answered with a bounded error', async () => {
    const paths = pathsIn('oversized-error');
    const throwing = {
      toJSON: () => {
        throw new Error('e'.repeat(LSP_DAEMON_MAX_LINE_LENGTH));
      },
    } as unknown as LspToolResult;
    await serve(paths, [
      { name: 'lsp_throwing_json', handler: async () => throwing },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    const [failed, good] = await Promise.allSettled([
      connection.call('lsp_throwing_json', {}, { cwd: '/work', timeoutMs: 30_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work', timeoutMs: 30_000 }),
    ]);

    expect(failed.status).toBe('rejected');
    if (failed.status === 'rejected') {
      expect((failed.reason as Error).message).toContain('exceeds');
    }
    expect(good).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: 'hover /work/a.ts' }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  }, 30_000);

  it('EOF on an attached connection rejects pending calls as unavailable', async () => {
    const paths = pathsIn('eof');
    const peerSockets = new Set<net.Socket>();
    const peerServer = net.createServer((socket) => {
      peerSockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => peerSockets.delete(socket));
      const reader = new LineReader();
      let attached = false;
      socket.on('data', (chunk: Buffer) => {
        if (attached) {
          socket.pause();
          socket.end();
          return;
        }
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: unknown; method?: unknown };
          if (request.method === 'attach' && typeof request.id === 'string') {
            attached = true;
            socket.write(
              encodeMessage({
                id: request.id,
                result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((resolve) => peerServer.listen(paths.socketPath, resolve));
    try {
      const connection = await connect(paths);
      const clientSocket = (connection as unknown as { socket: net.Socket }).socket;
      const pending = connection.call(
        'lsp_hover',
        { file: 'x'.repeat(7 * 1024 * 1024) },
        { cwd: '/work', timeoutMs: 2_000 },
      );

      await expect(pending).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      expect(connection.isClosed).toBe(true);
      expect(clientSocket.destroyed).toBe(true);
    } finally {
      for (const socket of peerSockets) socket.destroy();
      await new Promise<void>((resolve) => peerServer.close(() => resolve()));
    }
  }, 30_000);

  it('a throwing or rejecting tool rejects only its call and keeps the connection usable', async () => {
    const paths = pathsIn('tool-errors');
    await serve(paths, [
      {
        name: 'lsp_throws',
        handler: () => {
          throw new Error('sync tool failure');
        },
      },
      {
        name: 'lsp_rejects',
        handler: async () => {
          throw new Error('async tool failure');
        },
      },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    const results = await Promise.allSettled([
      connection.call('lsp_throws', {}, { cwd: '/work' }),
      connection.call('lsp_rejects', {}, { cwd: '/work' }),
      connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' }),
    ]);

    expect(results[0].status).toBe('rejected');
    if (results[0].status === 'rejected') {
      expect((results[0].reason as Error).message).toBe('sync tool failure');
    }
    expect(results[1].status).toBe('rejected');
    if (results[1].status === 'rejected') {
      expect((results[1].reason as Error).message).toBe('async tool failure');
    }
    expect(results[2]).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: 'hover /work/a.ts' }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('an oversized tool result is answered with an error and does not tear down the connection', async () => {
    const paths = pathsIn('oversized-result');
    const huge: LspToolResult = {
      content: [{ type: 'text', text: 'a'.repeat(LSP_DAEMON_MAX_LINE_LENGTH) }],
    };
    await serve(paths, [
      { name: 'lsp_huge', handler: async () => huge },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    const [big, small] = await Promise.allSettled([
      connection.call('lsp_huge', {}, { cwd: '/work', timeoutMs: 30_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work', timeoutMs: 30_000 }),
    ]);

    expect(big.status).toBe('rejected');
    if (big.status === 'rejected') {
      expect((big.reason as Error).message).toContain('exceeds');
    }
    expect(small).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: 'hover /work/a.ts' }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  }, 30_000);

  it('an oversized call request is rejected locally without affecting the connection', async () => {
    const paths = pathsIn('oversized-request');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);

    const [huge, small] = await Promise.allSettled([
      connection.call(
        'lsp_hover',
        { file: 'x'.repeat(LSP_DAEMON_MAX_LINE_LENGTH + 1) },
        { cwd: '/work', timeoutMs: 30_000 },
      ),
      connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work', timeoutMs: 30_000 }),
    ]);

    expect(huge.status).toBe('rejected');
    if (huge.status === 'rejected') {
      expect((huge.reason as Error).message).toContain('exceeds');
      expect(huge.reason).not.toBeInstanceOf(LspDaemonUnavailableError);
    }
    expect(small).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: 'hover /work/a.ts' }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  }, 30_000);

  it('locally rejects unencodable call arguments without disrupting the connection', async () => {
    const paths = pathsIn('unencodable-args');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const nonStringifiable = Object.create(null) as object;
    const throwingToJson = {
      file: 'a.ts',
      toJSON: () => {
        throw nonStringifiable;
      },
    };

    const results = await Promise.allSettled([
      connection.call('lsp_hover', { file: 'a.ts', extra: circular }, { cwd: '/work' }),
      connection.call('lsp_hover', { file: 'a.ts', line: 1n }, { cwd: '/work' }),
      connection.call('lsp_hover', throwingToJson, { cwd: '/work' }),
      connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' }),
    ]);

    for (const result of results.slice(0, 3)) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect((result.reason as Error).message).toContain('cannot be encoded');
        expect(result.reason).not.toBeInstanceOf(LspDaemonUnavailableError);
      }
    }
    expect(results[3]).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: 'hover /work/a.ts' }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('locally rejects call arguments that serialize to a non-record without disrupting the connection', async () => {
    const paths = pathsIn('non-record-args');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);
    const invalidArgs: Array<Record<string, unknown>> = [
      { file: 'a.ts', toJSON: () => undefined },
      { file: 'a.ts', toJSON: () => null },
      { file: 'a.ts', toJSON: () => [1, 2] },
    ];

    const results = await Promise.allSettled([
      ...invalidArgs.map((args) => connection.call('lsp_hover', args, { cwd: '/work' })),
      connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' }),
    ]);

    for (const result of results.slice(0, invalidArgs.length)) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect((result.reason as Error).message).toContain('must serialize to an object');
        expect(result.reason).not.toBeInstanceOf(LspDaemonUnavailableError);
      }
    }
    expect(results.at(-1)).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: 'hover /work/a.ts' }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('normalizes path arguments produced by a serialization hook', async () => {
    const paths = pathsIn('tojson-paths');
    await serve(paths, [
      {
        name: 'lsp_paths',
        handler: async (args: Record<string, unknown>): Promise<LspToolResult> => ({
          content: [{ type: 'text', text: `${String(args.file)}|${String(args.directory)}` }],
        }),
      },
    ]);
    const connection = await connect(paths);
    const args = {
      file: 'a.ts',
      directory: 'sub',
      toJSON: () => ({ file: 'a.ts', directory: 'sub' }),
    };

    const result = await connection.call('lsp_paths', args, { cwd: '/work' });

    expect(result.content[0].text).toBe(`${path.resolve('/work', 'a.ts')}|${path.resolve('/work', 'sub')}`);
  });

  it.each([
    ['invalid JSON', '{not json}\n'],
    ['invalid request envelope', `${JSON.stringify({ id: 'bad-call', method: 'call', tool: 'lsp_hover' })}\n`],
  ])('a malformed request (%s) on an attached connection closes it and releases its lease', async (_name, malformed) => {
    const paths = pathsIn('malformed-request');
    let ran = false;
    const server = await serve(paths, [
      {
        name: 'lsp_hover',
        handler: async (args: Record<string, unknown>): Promise<LspToolResult> => {
          ran = true;
          return { content: [{ type: 'text', text: `hover ${String(args.file)}` }] };
        },
      },
    ]);
    const healthy = await connect(paths);
    const raw = await rawConnect(paths.socketPath);
    raw.send({ id: 'attach-bad', method: 'attach' });
    expect((await raw.next()).id).toBe('attach-bad');
    await until(() => server.leaseCount() === 2);

    const closed = new Promise<void>((resolve) => raw.socket.once('close', () => resolve()));
    raw.socket.write(malformed);

    await closed;
    await until(() => server.leaseCount() === 1);
    expect(ran).toBe(false);
    await expect(healthy.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });
});

describe('LSP daemon wire protocol', () => {
  it('LineReader keeps a multi-byte character split across chunks intact', () => {
    const reader = new LineReader();
    const bytes = Buffer.from('ż\n', 'utf8');

    expect(reader.push(bytes.subarray(0, 1))).toEqual([]);
    expect(reader.push(bytes.subarray(1))).toEqual(['ż']);
  });

  it('LineReader rejects an oversized line that ends in a newline', () => {
    const reader = new LineReader();
    const line = Buffer.concat([Buffer.alloc(LSP_DAEMON_MAX_LINE_LENGTH + 1, 'a'), Buffer.from('\n')]);

    expect(() => reader.push(line)).toThrow('exceeds');
  });

  it('parseResponse accepts exactly one result or string error', () => {
    expect(parseResponse(JSON.stringify({ id: 'a', result: null }))).toEqual({ id: 'a', result: null });
    expect(parseResponse(JSON.stringify({ id: 'a', error: 'no' }))).toEqual({ id: 'a', error: 'no' });
    expect(parseResponse(JSON.stringify({ id: 'a', result: null, error: 'no' }))).toBeNull();
    expect(parseResponse(JSON.stringify({ id: 'a', error: 1 }))).toBeNull();
    expect(parseResponse(JSON.stringify({ id: 'a' }))).toBeNull();
  });
});

describe('LSP daemon start and attach failures', () => {
  it('a second daemon on the same paths refuses to start, and the first stays reachable', async () => {
    const paths = pathsIn('second-daemon');
    await serve(paths, [hoverTool()]);
    await expect(
      startLspDaemonServer({ socketPath: paths.socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow();
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('a start after a crash replaces the pid file and socket that the dead daemon left', async () => {
    const paths = pathsIn('crashed');
    // No process has this pid: the files are what a daemon killed with SIGKILL leaves behind.
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: 2_000_000_000, startTime: 1, protocol: 1 }), { mode: 0o600 });
    fs.writeFileSync(paths.socketPath, '');

    await serve(paths, [hoverTool()]);

    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it.each([
    ['empty', ''],
    ['truncated', '{"pid":'],
  ])('a start after a %s pid file replaces it', async (_name, malformed) => {
    const paths = pathsIn('malformed-pid');
    fs.writeFileSync(paths.pidPath, malformed, { mode: 0o600 });

    await serve(paths, [hoverTool()]);

    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('concurrent starts after a crash leave one daemon and its pid file', async () => {
    const paths = pathsIn('concurrent-recovery');
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: 2_000_000_000, startTime: 1, protocol: 1 }), { mode: 0o600 });
    fs.writeFileSync(paths.socketPath, '');
    const options = { socketPath: paths.socketPath, pidPath: paths.pidPath, tools: [hoverTool()] };

    const results = await Promise.allSettled([startLspDaemonServer(options), startLspDaemonServer(options)]);
    const started = results.filter(
      (result): result is PromiseFulfilledResult<LspDaemonServer> => result.status === 'fulfilled',
    );
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    for (const result of started) servers.push(result.value);

    expect(started).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0].reason as Error).message).toContain('already running');
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('a start on a socket that still answers refuses, and does not remove the socket', async () => {
    const paths = pathsIn('live-socket');
    await serve(paths, [hoverTool()]);
    fs.rmSync(paths.pidPath);
    await expect(
      startLspDaemonServer({ socketPath: paths.socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('already answers');
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('a listen failure after claiming the pid file removes its artifacts and allows a later start', async () => {
    const paths = pathsIn('bind-failure');
    const missingSocket = path.join(scratch, 'missing-socket-dir', 'd.sock');
    await expect(
      startLspDaemonServer({ socketPath: missingSocket, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow();

    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.readdirSync(paths.dir)).toEqual([]);

    await serve(paths, [hoverTool()]);
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('an attach to a daemon that accepts the connection and never answers is refused as unavailable', async () => {
    const paths = pathsIn('silent');
    const stop = await listenWith(paths.socketPath, () => undefined);
    try {
      await expect(LspDaemonConnection.attach(paths.socketPath)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    } finally {
      await stop();
    }
  }, 15_000);

  it('an attach to a daemon that closes the connection at once is refused as unavailable', async () => {
    const paths = pathsIn('closing');
    const stop = await listenWith(paths.socketPath, (socket) => socket.end());
    try {
      await expect(LspDaemonConnection.attach(paths.socketPath)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    } finally {
      await stop();
    }
  });

  const unreachableEndpoints: Array<[string, (paths: LspDaemonPaths) => void]> = [
    ['missing', () => undefined],
    ['refused', (paths) => fs.writeFileSync(paths.socketPath, '')],
  ];

  it.each(unreachableEndpoints)(
    'an attach to a %s endpoint is refused as unavailable and clears the attach deadline',
    async (_name, prepare) => {
      const paths = pathsIn('attach-unreachable');
      prepare(paths);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      await expect(LspDaemonConnection.attach(paths.socketPath)).rejects.toBeInstanceOf(LspDaemonUnavailableError);

      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('an oversized attach reply is refused as unavailable and clears the attach deadline', async () => {
    const paths = pathsIn('oversized-attach');
    let markDetached!: () => void;
    const detached = new Promise<void>((resolve) => {
      markDetached = resolve;
    });
    const peerSockets = new Set<net.Socket>();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      peerSockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('end', () => markDetached());
      socket.on('close', () => {
        peerSockets.delete(socket);
        markDetached();
      });
      let replied = false;
      socket.on('data', () => {
        if (replied) return;
        replied = true;
        socket.write(Buffer.alloc(LSP_DAEMON_MAX_LINE_LENGTH + 1, 'a'));
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.socketPath, resolve));
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await expect(LspDaemonConnection.attach(paths.socketPath)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      expect(vi.getTimerCount()).toBe(0);
      await detached;
    } finally {
      for (const socket of peerSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it('an attach response with another protocol version is refused as unavailable', async () => {
    const paths = pathsIn('protocol-version');
    const stop = await listenWith(paths.socketPath, (socket) => {
      const reader = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: unknown };
          if (typeof request.id === 'string') {
            socket.write(
              encodeMessage({
                id: request.id,
                result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION + 1 },
              }),
            );
          }
        }
      });
    });
    try {
      await expect(LspDaemonConnection.attach(paths.socketPath)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    } finally {
      await stop();
    }
  });

  const invalidAttachReplies: Array<[string, (id: string) => string]> = [
    ['malformed JSON', (_id: string) => 'not-json\n'],
    ['refused attach', (id: string) => encodeMessage({ id, error: 'busy' })],
    ['non-object result', (id: string) => encodeMessage({ id, result: 'nope' })],
    ['missing pid', (id: string) => encodeMessage({ id, result: { protocol: LSP_DAEMON_PROTOCOL_VERSION } })],
  ];

  it.each(invalidAttachReplies)('an attach response with %s is refused as unavailable', async (_name, makeReply) => {
    const paths = pathsIn('attach-invalid');
    const stop = await listenWith(paths.socketPath, (socket) => {
      const reader = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: unknown };
          if (typeof request.id === 'string') socket.write(makeReply(request.id));
        }
      });
    });
    try {
      await expect(LspDaemonConnection.attach(paths.socketPath)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    } finally {
      await stop();
    }
  });

  it.each([
    ['invalid JSON', 'not-json\n'],
    ['invalid response envelope', `${JSON.stringify({ id: 'wrong', result: null, error: 'both' })}\n`],
  ])('a malformed daemon reply (%s) rejects all pending calls and closes the connection', async (_name, malformed) => {
    const paths = pathsIn('malformed-reply');
    const stop = await listenWith(paths.socketPath, (socket) => {
      const reader = new LineReader();
      let attached = false;
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: unknown; method?: unknown };
          if (typeof request.id !== 'string') continue;
          if (request.method === 'attach') {
            attached = true;
            socket.write(
              encodeMessage({
                id: request.id,
                result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION },
              }),
            );
          } else if (request.method === 'call' && attached) {
            socket.write(malformed.replace('wrong', request.id));
          }
        }
      });
    });
    try {
      const connection = await connect(paths);
      const clientSocket = (connection as unknown as { socket: net.Socket }).socket;
      const pending = [
        connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' }),
        connection.call('lsp_hover', { file: 'b.ts' }, { cwd: '/work' }),
      ];
      const results = await Promise.allSettled(pending);

      for (const result of results) {
        expect(result.status).toBe('rejected');
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(LspDaemonUnavailableError);
        }
      }
      expect(connection.isClosed).toBe(true);
      expect(clientSocket.destroyed).toBe(true);
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).rejects.toBeInstanceOf(
        LspDaemonUnavailableError,
      );
    } finally {
      await stop();
    }
  });

  it('an oversized message from the daemon closes the connection and rejects calls as unavailable', async () => {
    const paths = pathsIn('oversized-response');
    const stop = await listenWith(paths.socketPath, (socket) => {
      const reader = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: unknown; method?: unknown };
          if (typeof request.id !== 'string') continue;
          if (request.method === 'attach') {
            socket.write(
              encodeMessage({
                id: request.id,
                result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION },
              }),
            );
          } else {
            socket.write(Buffer.alloc(LSP_DAEMON_MAX_LINE_LENGTH + 1, 'a'));
          }
        }
      });
    });
    try {
      const connection = await LspDaemonConnection.attach(paths.socketPath);
      connections.push(connection);
      await expect(
        connection.call('lsp_hover', {}, { cwd: '/work', timeoutMs: 5_000 }),
      ).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    } finally {
      await stop();
    }
  }, 30_000);
});
