import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import {
  LSP_DAEMON_MAX_LINE_LENGTH,
  LSP_DAEMON_PROTOCOL_VERSION,
  LineReader,
  encodeMessage,
} from '../protocol.js';
import { LspDaemonConnection, LspDaemonUnavailableError } from '../client.js';
import { startLspDaemonServer, type LspDaemonServer } from '../server.js';
import { createDaemonTestHarness, type LspDaemonPaths } from './daemon-test-helpers.js';

const chmodControl = vi.hoisted(() => ({ fail: false }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      if (chmodControl.fail) throw new Error('chmod failed');
      return actual.chmodSync(...args);
    },
  };
});

const harness = createDaemonTestHarness();
const { servers, connections, pathsIn, listenWith, hoverTool, serve, connect, rawConnect } = harness;

/** Leaves a socket file at entryPath that no listener serves, as a daemon killed after binding would. */
async function createStaleSocket(entryPath: string): Promise<void> {
  const tempPath = path.join(path.dirname(entryPath), '.s');
  fs.rmSync(tempPath, { force: true });
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(tempPath, resolve);
  });
  fs.renameSync(tempPath, entryPath);
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

beforeEach(() => {
  harness.setup();
});

afterEach(async () => {
  chmodControl.fail = false;
  await harness.cleanup();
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('a start after a crash replaces the pid file and socket that the dead daemon left', async () => {
    const paths = pathsIn('crashed');
    // No process has this pid: the files are what a daemon killed with SIGKILL leaves behind.
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: 2_000_000_000, startTime: 1, protocol: 1 }), { mode: 0o600 });
    if (process.platform !== 'win32') await createStaleSocket(paths.socketPath);

    await serve(paths, [hoverTool()]);

    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('concurrent starts after a crash leave one daemon and its pid file', async () => {
    const paths = pathsIn('concurrent-recovery');
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: 2_000_000_000, startTime: 1, protocol: 1 }), { mode: 0o600 });
    if (process.platform !== 'win32') await createStaleSocket(paths.socketPath);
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('a start on a socket that still answers refuses, and does not remove the socket', async () => {
    const paths = pathsIn('live-socket');
    await serve(paths, [hoverTool()]);
    fs.rmSync(paths.pidPath);
    const duplicate = startLspDaemonServer({
      socketPath: paths.socketPath,
      pidPath: paths.pidPath,
      tools: [hoverTool()],
    });
    if (process.platform === 'win32') {
      await expect(duplicate).rejects.toThrow();
    } else {
      await expect(duplicate).rejects.toThrow('already answers');
    }
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('a listen failure after claiming the pid file removes its artifacts and allows a later start', async () => {
    const paths = pathsIn('bind-failure');
    let failingSocket = path.join(path.dirname(paths.dir), 'missing-socket-dir', 'd.sock');
    let stopConflict: (() => Promise<void>) | undefined;
    if (process.platform === 'win32') {
      failingSocket = pathsIn('bind-failure-conflict').socketPath;
      stopConflict = await listenWith(failingSocket, () => undefined);
    }
    try {
      await expect(
        startLspDaemonServer({ socketPath: failingSocket, pidPath: paths.pidPath, tools: [hoverTool()] }),
      ).rejects.toThrow();
    } finally {
      await stopConflict?.();
    }

    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.readdirSync(paths.dir)).toEqual([]);

    await serve(paths, [hoverTool()]);
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
    ...(process.platform === 'win32'
      ? []
      : ([['refused', (paths) => fs.writeFileSync(paths.socketPath, '')]] as Array<
          [string, (paths: LspDaemonPaths) => void]
        >)),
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
    [
      'non-primitive protocol',
      (id: string) =>
        encodeMessage({ id, result: { pid: process.pid, protocol: { toString: null } } }),
    ],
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

  it('an attach response with a mismatched id is refused, destroys the socket, and clears the deadline', async () => {
    const paths = pathsIn('attach-mismatched-id');
    let markClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    const peerSockets = new Set<net.Socket>();
    let peerSocket: net.Socket | undefined;
    const server = net.createServer((socket) => {
      peerSocket = socket;
      peerSockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        peerSockets.delete(socket);
        markClosed();
      });
      const reader = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: unknown };
          if (typeof request.id === 'string') {
            socket.write(
              encodeMessage({
                id: `${request.id}-wrong`,
                result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.socketPath, resolve));
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await expect(LspDaemonConnection.attach(paths.socketPath)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      expect(vi.getTimerCount()).toBe(0);
      await closed;
      expect(peerSocket?.destroyed).toBe(true);
    } finally {
      for (const socket of peerSockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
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
        connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } }),
        connection.call('lsp_hover', { file: 'b.ts' }, { context: { cwd: '/work', groupedOutput: false } }),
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
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).rejects.toBeInstanceOf(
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
        connection.call('lsp_hover', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 5_000 }),
      ).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    } finally {
      await stop();
    }
  }, 30_000);

  it.skipIf(process.platform === 'win32')('a socket near the Unix pathname limit starts and serves calls', async () => {
    const paths = pathsIn('long-socket');
    let longDir = paths.dir;
    const targetParentLength = 96;
    while (longDir.length < targetParentLength) {
      const segmentLength = Math.min(50, targetParentLength - longDir.length - 1);
      if (segmentLength <= 0) break;
      longDir = path.join(longDir, 'a'.repeat(segmentLength));
    }
    fs.mkdirSync(longDir, { recursive: true });
    const socketPath = path.join(longDir, 'd.sock');
    expect(Buffer.byteLength(socketPath)).toBeLessThan(104);

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()]);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it.skipIf(process.platform === 'win32')('closing preserves a replacement pid file and socket path', async () => {
    const paths = pathsIn('replaced-ownership');
    const server = await serve(paths, [hoverTool()]);
    fs.rmSync(paths.socketPath);
    const replacement = net.createServer();
    await new Promise<void>((resolve) => replacement.listen(paths.socketPath, resolve));
    const replacementPid = JSON.stringify({ pid: process.pid + 1, protocol: LSP_DAEMON_PROTOCOL_VERSION });
    fs.writeFileSync(paths.pidPath, replacementPid, { mode: 0o600 });
    try {
      await server.close();

      expect(fs.readFileSync(paths.pidPath, 'utf8')).toBe(replacementPid);
      expect(fs.existsSync(paths.socketPath)).toBe(true);
      const probe = await rawConnect(paths.socketPath);
      probe.socket.destroy();
    } finally {
      await new Promise<void>((resolve) => replacement.close(() => resolve()));
    }
  });

  it.skipIf(process.platform === 'win32')('closing preserves a replacement socket while it still owns the pid file', async () => {
    const paths = pathsIn('replaced-socket-owned-pid');
    const server = await serve(paths, [hoverTool()]);
    fs.rmSync(paths.socketPath);
    const replacement = net.createServer();
    await new Promise<void>((resolve) => replacement.listen(paths.socketPath, resolve));
    try {
      await server.close();

      expect(fs.existsSync(paths.pidPath)).toBe(false);
      expect(fs.existsSync(paths.socketPath)).toBe(true);
      const probe = await rawConnect(paths.socketPath);
      probe.socket.destroy();
    } finally {
      await new Promise<void>((resolve) => replacement.close(() => resolve()));
    }
  });

  it.skipIf(process.platform === 'win32')('a chmod failure after listen closes the listener and removes pid artifacts', async () => {
    const paths = pathsIn('chmod-failure');
    chmodControl.fail = true;
    try {
      await expect(
        startLspDaemonServer({ socketPath: paths.socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
      ).rejects.toThrow('chmod failed');
    } finally {
      chmodControl.fail = false;
    }

    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(fs.readdirSync(paths.dir)).toEqual([]);

    await serve(paths, [hoverTool()]);
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });
});
