import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { LSP_DAEMON_MAX_LINE_LENGTH, LineReader, parseResponse, type LspToolResult } from '../protocol.js';
import { LspDaemonConnection, LspDaemonUnavailableError } from '../client.js';
import { LSP_DAEMON_IDLE_MS, pidClaimLockName, type LspDaemonTool } from '../server.js';
import { readLspDaemonStatus } from '../ensure.js';
import { connect, hoverTool, installDaemonTestHooks, pathsIn, rawConnect, serve, until } from './daemon-test-helpers.js';

installDaemonTestHooks();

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

  it('status reports the running daemon pid and that it is reachable', async () => {
    const paths = pathsIn('status');
    await serve(paths, [hoverTool()]);

    const status = await readLspDaemonStatus(paths);

    expect(status.reachable).toBe(true);
    expect(status.pid).toBe(process.pid);
    expect(status.pidAlive).toBe(true);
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

  it('close destroys the transport when the daemon does not close its side', async () => {
    const paths = pathsIn('close-destroy');
    const sockets: net.Socket[] = [];
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      const reader = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: string; method?: string };
          if (request.method === 'attach') {
            socket.write(JSON.stringify({ id: request.id, result: { pid: process.pid, protocol: 1 } }) + '\n');
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.socketPath, resolve));
    try {
      const connection = await LspDaemonConnection.attach(paths.socketPath);
      connection.close();
      const socket = (connection as unknown as { socket: net.Socket }).socket;

      expect(connection.isClosed).toBe(true);
      expect(socket.destroyed).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a malformed error response closes the connection as daemon unavailability', async () => {
    const paths = pathsIn('malformed-error');
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      const reader = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: string; method?: string };
          if (request.method === 'attach') {
            socket.write(JSON.stringify({ id: request.id, result: { pid: process.pid, protocol: 1 } }) + '\n');
          } else if (request.method === 'call') {
            socket.write(JSON.stringify({ id: request.id, error: { toString: null, valueOf: null } }) + '\n');
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.socketPath, resolve));
    try {
      const connection = await LspDaemonConnection.attach(paths.socketPath);
      const pending = connection.call('lsp_hover', {}, { cwd: '/work', timeoutMs: 2_000 });

      await expect(pending).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      expect(connection.isClosed).toBe(true);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('an oversized reply rejects pending calls as daemon unavailability', async () => {
    const paths = pathsIn('oversized-reply');
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
      const reader = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const request = JSON.parse(line) as { id?: string; method?: string };
          if (request.method === 'attach') {
            socket.write(JSON.stringify({ id: request.id, result: { pid: process.pid, protocol: 1 } }) + '\n');
          } else if (request.method === 'call') {
            socket.write(Buffer.alloc(LSP_DAEMON_MAX_LINE_LENGTH + 1, 'a'));
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(paths.socketPath, resolve));
    try {
      const connection = await LspDaemonConnection.attach(paths.socketPath);
      const first = connection.call('lsp_hover', {}, { cwd: '/work', timeoutMs: 2_000 });
      const second = connection.call('lsp_hover', {}, { cwd: '/work', timeoutMs: 2_000 });

      await expect(first).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      await expect(second).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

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
});

describe('LSP daemon wire protocol', () => {
  it('LineReader keeps a multi-byte character split across chunks intact', () => {
    const reader = new LineReader();
    const bytes = Buffer.from('ż\n', 'utf8');

    expect(reader.push(bytes.subarray(0, 1))).toEqual([]);
    expect(reader.push(bytes.subarray(1))).toEqual(['ż']);
  });

  it('LineReader rejects an oversized complete line', () => {
    const reader = new LineReader();

    expect(() => reader.push(Buffer.from('a'.repeat(LSP_DAEMON_MAX_LINE_LENGTH + 1) + '\n'))).toThrow(
      `LSP daemon message exceeds ${LSP_DAEMON_MAX_LINE_LENGTH} characters`,
    );
  });

  it('parseResponse rejects a non-string error payload and accepts a string error', () => {
    expect(parseResponse(JSON.stringify({ id: '1', error: { toString: null, valueOf: null } }))).toBeNull();
    expect(parseResponse(JSON.stringify({ id: '1' }))).toBeNull();
    expect(parseResponse(JSON.stringify({ id: '1', result: null, error: 'both' }))).toBeNull();
    expect(parseResponse(JSON.stringify({ id: '1', error: 'failed' }))).toEqual({ id: '1', error: 'failed' });
    expect(parseResponse(JSON.stringify({ id: '1', result: null }))).toEqual({ id: '1', result: null });
  });

  it('pidClaimLockName treats relative and absolute spellings of the same path alike', () => {
    const relative = path.join('relative', 'd.pid');

    expect(pidClaimLockName(relative)).toBe(pidClaimLockName(path.resolve(relative)));
  });
});
