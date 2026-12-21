import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as net from 'net';
import * as path from 'path';
import {
  LSP_DAEMON_MAX_LINE_LENGTH,
  LSP_DAEMON_PROTOCOL_VERSION,
  LineReader,
  encodeMessage,
  parseResponse,
  type LspToolResult,
} from '../protocol.js';
import { LspDaemonUnavailableError } from '../client.js';
import { startLspDaemonServer, type LspDaemonTool } from '../server.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const harness = createDaemonTestHarness();
const { pathsIn, hoverTool, serve, connect, rawConnect, until } = harness;

beforeEach(() => {
  harness.setup();
});

afterEach(async () => {
  await harness.cleanup();
});

describe('LSP daemon server and client', () => {
  it('two clients share one language server start', async () => {
    const paths = pathsIn('shared');
    let starts = 0;
    await serve(paths, [hoverTool(() => { starts += 1; })]);
    const first = await connect(paths);
    const second = await connect(paths);

    const args = { file: '/work/a.ts', line: 1, character: 0 };
    const a = await first.call('lsp_hover', args, { context: CALLER });
    const b = await second.call('lsp_hover', args, { context: CALLER });

    expect(a.content[0].text).toBe(b.content[0].text);
    expect(starts).toBe(1);
  });

  it('resolves relative file arguments against the client working directory', async () => {
    const paths = pathsIn('cwd');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);

    const result = await connection.call('lsp_hover', { file: 'rel.ts' }, { context: CALLER });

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

    const pending = connection.call('lsp_hover', {}, { context: CALLER, signal: controller.signal });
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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

    await expect(connection.call('lsp_hover', {}, { context: CALLER, timeoutMs: 50 })).rejects.toThrow(
      'timed out after 50 ms',
    );
  });

  it('an unknown tool name is an error response', async () => {
    const paths = pathsIn('unknown');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);

    await expect(connection.call('nope', {}, { context: CALLER })).rejects.toThrow('Unknown LSP tool: nope');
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

    raw.send({ id: 'slow-1', method: 'call', tool: 'lsp_slow', args: {}, context: CALLER });
    await until(() => held.release !== undefined);
    raw.send({ id: 'slow-1', method: 'cancel' });
    // The daemon reads its input in order, so this reply proves the cancel was handled before the slow tool finishes.
    raw.send({ id: 'hover-0', method: 'call', tool: 'lsp_hover', args: { file: '/work/a.ts' }, context: CALLER });
    expect((await raw.next()).id).toBe('hover-0');

    held.release?.({ content: [{ type: 'text', text: 'late' }] });
    raw.send({ id: 'hover-1', method: 'call', tool: 'lsp_hover', args: { file: '/work/a.ts' }, context: CALLER });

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
    const pending = connection.call('lsp_hover', {}, { context: CALLER });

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

    raw.send({ id: 'call-1', method: 'call', tool: 'lsp_hover', args: {}, context: CALLER });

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

    await expect(connection.call('lsp_circular', {}, { context: CALLER, timeoutMs: 2_000 })).rejects.toThrow(
      'cannot be encoded',
    );
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('a tool that returns no result is answered with an error, and the connection stays usable', async () => {
    const paths = pathsIn('no-result');
    await serve(paths, [
      { name: 'lsp_nothing', handler: async () => undefined as unknown as LspToolResult },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    await expect(connection.call('lsp_nothing', {}, { context: CALLER, timeoutMs: 2_000 })).rejects.toThrow(
      'returned no result',
    );
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
      connection.call('lsp_bad_rejection', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } }),
    ]);

    expect(failed.status).toBe('rejected');
    if (failed.status === 'rejected') {
      expect((failed.reason as Error).message).toBe('Unknown error');
    }
    expect(good).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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

    await expect(connection.call('lsp_omitted', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 })).rejects.toThrow(
      'cannot be encoded',
    );
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('a tool result that serializes to null is rejected as an invalid per-call error', async () => {
    const paths = pathsIn('null-result');
    const nullResult = { toJSON: () => null } as unknown as LspToolResult;
    await serve(paths, [
      { name: 'lsp_null', handler: async () => nullResult },
      hoverTool(),
    ]);
    const connection = await connect(paths);

    const [failed, good] = await Promise.allSettled([
      connection.call('lsp_null', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } }),
    ]);

    expect(failed.status).toBe('rejected');
    if (failed.status === 'rejected') {
      expect((failed.reason as Error).message).toContain('invalid result');
      expect(failed.reason).not.toBeInstanceOf(LspDaemonUnavailableError);
    }
    expect(good).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
        { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 },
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
      connection.call('lsp_throws', {}, { context: { cwd: '/work', groupedOutput: false } }),
      connection.call('lsp_rejects', {}, { context: { cwd: '/work', groupedOutput: false } }),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } }),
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
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
      connection.call('lsp_hover', { file: 'a.ts', extra: circular }, { context: { cwd: '/work', groupedOutput: false } }),
      connection.call('lsp_hover', { file: 'a.ts', line: 1n }, { context: { cwd: '/work', groupedOutput: false } }),
      connection.call('lsp_hover', throwingToJson, { context: { cwd: '/work', groupedOutput: false } }),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } }),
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
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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
      ...invalidArgs.map((args) => connection.call('lsp_hover', args, { context: { cwd: '/work', groupedOutput: false } })),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } }),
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
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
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

    const result = await connection.call('lsp_paths', args, { context: { cwd: '/work', groupedOutput: false } });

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
    await expect(healthy.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });
});

  it('rejects a call that exceeds the line limit after path normalization', async () => {
    const paths = pathsIn('normalized-oversized');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);
    const cwd = '/work';
    const dummyId = '00000000-0000-0000-0000-000000000000';
    const baseLength = JSON.stringify({
      id: dummyId,
      method: 'call',
      tool: 'lsp_hover',
      args: { file: '' },
    }).length;
    const normalizedPrefix = path.resolve(cwd, 'x').length - 1;
    const relative = 'x'.repeat(LSP_DAEMON_MAX_LINE_LENGTH - baseLength);
    expect(normalizedPrefix).toBeGreaterThan(0);
    const args = { file: 'a.ts', toJSON: () => ({ file: relative }) };

    const [huge, small] = await Promise.allSettled([
      connection.call('lsp_hover', args, { cwd, timeoutMs: 30_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { cwd, timeoutMs: 30_000 }),
    ]);

    expect(huge.status).toBe('rejected');
    if (huge.status === 'rejected') {
      expect((huge.reason as Error).message).toContain('exceeds');
      expect(huge.reason).not.toBeInstanceOf(LspDaemonUnavailableError);
    }
    expect(small).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  }, 30_000);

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

  it('a directory this user cannot use is reported as unavailable, so the caller falls back', async () => {
    const paths = pathsIn('blocked');
    const notADirectory = path.join(paths.dir, 'file');
    fs.writeFileSync(notADirectory, '');
    const blocked = { dir: notADirectory, socketPath: path.join(notADirectory, 'd.sock'), pidPath: path.join(notADirectory, 'd.pid') };
    await expect(
      ensureLspDaemonConnection({ paths: blocked, entryPath: fileURLToPath(import.meta.url), spawnDaemon: () => undefined }),
    ).rejects.toBeInstanceOf(LspDaemonUnavailableError);
  });

  it.runIf(process.platform !== 'win32')('the daemon directory carries the uid, so users on one host do not share it', () => {
    const dir = resolveLspDaemonPaths().dir;
    expect(path.basename(path.dirname(dir))).toBe(`lsp-daemon-${process.getuid?.()}`);
  });
});

describe('LSP daemon ensure', () => {
  it('concurrent clients start exactly one daemon', async () => {
    const paths = pathsIn('ensure-once');
    let spawns = 0;
    const spawnDaemon = (): void => {
      spawns += 1;
      void serve(paths, [hoverTool()]);
    };
    const entryPath = fileURLToPath(import.meta.url);

    const [first, second] = await Promise.all([
      ensureLspDaemonConnection({ paths, entryPath, spawnDaemon }),
      ensureLspDaemonConnection({ paths, entryPath, spawnDaemon }),
    ]);
    connections.push(first, second);

    expect(spawns).toBe(1);
    expect(first.pid).toBe(second.pid);
  });

  it('a stale socket file of a dead daemon is removed before starting a new one', async () => {
    const paths = pathsIn('stale');
    fs.writeFileSync(paths.socketPath, 'not a socket');
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: 999999999, startTime: 1, protocol: 1 }));
    let spawns = 0;
    const entryPath = fileURLToPath(import.meta.url);

    const connection = await ensureLspDaemonConnection({
      paths,
      entryPath,
      spawnDaemon: () => {
        spawns += 1;
        void serve(paths, [hoverTool()]);
      },
    });
    connections.push(connection);

    expect(spawns).toBe(1);
    expect(connection.pid).toBe(process.pid);
  });

  it('a pipe name is random on each call and has the Windows pipe form', () => {
    const first = newPipeName();

    expect(first).toMatch(/^\\\\\.\\pipe\\omc-lsp-daemon-[0-9a-f]{32}$/);
    expect(newPipeName()).not.toBe(first);
  });

  it('each daemon start on a pipe records its new name in the pid file, and the start after a stop uses another', async () => {
    const paths = pathsIn('pipe-fresh');
    const names: string[] = [];
    const nextPipeName = (): string => {
      const name = path.join(paths.dir, `${randomUUID()}.sock`);
      names.push(name);
      return name;
    };
    const spawnDaemon = (endpoint: string): void => {
      void serve({ ...paths, socketPath: endpoint }, [hoverTool()]);
    };
    const entryPath = fileURLToPath(import.meta.url);

    connections.push(await ensureLspDaemonConnection({ paths, entryPath, nextPipeName, spawnDaemon }));
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).socketPath).toBe(names[0]);
    await servers[0].close();

    connections.push(await ensureLspDaemonConnection({ paths, entryPath, nextPipeName, spawnDaemon }));
    expect(names).toHaveLength(2);
    expect(names[1]).not.toBe(names[0]);
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).socketPath).toBe(names[1]);
  }, 20_000);

  it('a client attaches to the pipe named in the pid file and starts nothing', async () => {
    const paths = pathsIn('pipe-recorded');
    await serve({ ...paths, socketPath: path.join(paths.dir, 'recorded.sock') }, [hoverTool()]);
    let spawns = 0;

    const connection = await ensureLspDaemonConnection({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      // The socket path of paths is not where the daemon listens, so only the recorded name can be attached to.
      nextPipeName: () => path.join(paths.dir, 'unused.sock'),
      spawnDaemon: () => {
        spawns += 1;
      },
    });
    connections.push(connection);

    expect(spawns).toBe(0);
    expect(connection.pid).toBe(process.pid);
  });

  it('a pipe daemon whose pid file is missing is not attached to, and a new daemon is started', async () => {
    const paths = pathsIn('pipe-missing');
    await serve({ ...paths, socketPath: path.join(paths.dir, 'old.sock') }, [hoverTool()]);
    fs.rmSync(paths.pidPath);
    let spawns = 0;

    const connection = await ensureLspDaemonConnection({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      nextPipeName: () => path.join(paths.dir, 'new.sock'),
      spawnDaemon: (endpoint) => {
        spawns += 1;
        void serve({ ...paths, socketPath: endpoint }, [hoverTool()]);
      },
    });
    connections.push(connection);

    expect(spawns).toBe(1);
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).socketPath).toBe(path.join(paths.dir, 'new.sock'));
  }, 20_000);

  it('a pipe daemon whose pid file is stale is replaced by a new daemon', async () => {
    const paths = pathsIn('pipe-stale');
    fs.writeFileSync(
      paths.pidPath,
      JSON.stringify({ pid: 999999999, startTime: 1, protocol: 1, socketPath: path.join(paths.dir, 'gone.sock') }),
    );
    let spawns = 0;

    const connection = await ensureLspDaemonConnection({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      nextPipeName: () => path.join(paths.dir, 'fresh.sock'),
      spawnDaemon: (endpoint) => {
        spawns += 1;
        void serve({ ...paths, socketPath: endpoint }, [hoverTool()]);
      },
    });
    connections.push(connection);

    expect(spawns).toBe(1);
    expect(connection.pid).toBe(process.pid);
  }, 20_000);

  it('a socket owned by another uid is refused', () => {
    const paths = pathsIn('foreign');
    const foreignUid = (process.getuid?.() ?? 0) + 1;

    expect(() => assertSocketOwner(paths.socketPath, () => ({ uid: foreignUid }))).toThrow(/belongs to uid/);
  });

  it.runIf(process.platform !== 'win32')('a socket owned by another uid is refused before any attach, and nothing is spawned', async () => {
    const paths = pathsIn('foreign-socket');
    // The file stands in for a socket that another user owns; the injected check reports that owner.
    fs.writeFileSync(paths.socketPath, '');
    const foreignUid = (process.getuid?.() ?? 0) + 1;
    let spawns = 0;

    await expect(
      ensureLspDaemonConnection({
        paths,
        entryPath: fileURLToPath(import.meta.url),
        checkSocketOwner: (socketPath) => assertSocketOwner(socketPath, () => ({ uid: foreignUid })),
        spawnDaemon: () => {
          spawns += 1;
        },
      }),
    ).rejects.toThrow(/belongs to uid/);
    expect(spawns).toBe(0);
  });

  it.runIf(process.platform !== 'win32')('a daemon directory that is open to others is made private before a daemon starts', async () => {
    const paths = pathsIn('open-dir');
    fs.chmodSync(paths.dir, 0o755);
    let modeAtSpawn = -1;

    // The spawn is a no-op, so the start waits out its timeout and fails; the mode is checked as the daemon would start.
    await expect(
      ensureLspDaemonConnection({
        paths,
        entryPath: fileURLToPath(import.meta.url),
        spawnDaemon: () => {
          modeAtSpawn = fs.statSync(paths.dir).mode & 0o777;
        },
      }),
    ).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(modeAtSpawn).toBe(0o700);
  }, 20_000);

  it.runIf(process.platform !== 'win32')('a daemon directory owned by another uid is refused, and nothing is spawned', async () => {
    const paths = pathsIn('foreign-dir');
    // The directory belongs to this uid; the process is made to look like another user.
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    let spawns = 0;
    try {
      await expect(
        ensureLspDaemonConnection({
          paths,
          entryPath: fileURLToPath(import.meta.url),
          spawnDaemon: () => {
            spawns += 1;
          },
        }),
      ).rejects.toThrow(/not a real directory owned by this user/);
    } finally {
      getuid.mockRestore();
    }
    expect(spawns).toBe(0);
  });

  it.runIf(process.platform !== 'win32')('a daemon directory that is a symlink is refused, and nothing is spawned', async () => {
    const real = path.join(scratch, 'real-dir');
    fs.mkdirSync(real, { mode: 0o700 });
    const link = path.join(scratch, 'link-dir');
    fs.symlinkSync(real, link, 'dir');
    const linked = { dir: link, socketPath: path.join(link, 'd.sock'), pidPath: path.join(link, 'd.pid') };
    let spawns = 0;

    await expect(
      ensureLspDaemonConnection({
        paths: linked,
        entryPath: fileURLToPath(import.meta.url),
        spawnDaemon: () => {
          spawns += 1;
        },
      }),
    ).rejects.toThrow(/not a real directory owned by this user/);
    expect(spawns).toBe(0);
  });

  it('a missing daemon bundle is an unavailable error and starts nothing', async () => {
    const paths = pathsIn('no-bundle');
    let spawns = 0;

    await expect(
      ensureLspDaemonConnection({
        paths,
        entryPath: path.join(paths.dir, 'missing.cjs'),
        spawnDaemon: () => {
          spawns += 1;
        },
      }),
    ).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(spawns).toBe(0);
  });

  it('the socket path changes with OMC_LSP_* settings and is stable otherwise', () => {
    process.env.OMC_LSP_IDLE_TIMEOUT_MS = '1000';
    const first = resolveLspDaemonPaths().socketPath;
    expect(resolveLspDaemonPaths().socketPath).toBe(first);

    process.env.OMC_LSP_IDLE_TIMEOUT_MS = '2000';
    expect(resolveLspDaemonPaths().socketPath).not.toBe(first);
  });
});

describe('LSP daemon shared connection', () => {
  it('a call through the shared daemon returns the tool result', async () => {
    const paths = pathsIn('shared-call');
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        void serve(paths, [hoverTool()]);
      },
    }));

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
    await shared.close();
  });

  it('after the daemon stops, the next call starts it again and succeeds', async () => {
    const paths = pathsIn('reconnect');
    let spawns = 0;
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        spawns += 1;
        void serve(paths, [hoverTool()]);
      },
    }));
    await shared.call('lsp_hover', { file: 'a.ts' }, CALLER);
    expect(spawns).toBe(1);

    await servers[0].close();
    // Wait until the client has seen the close, so the next call takes the reconnect path.
    await until(() => (shared as unknown as { sharedConnection: { isClosed: boolean } | null }).sharedConnection?.isClosed === true);

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
    expect(spawns).toBe(2);
    await shared.close();
  }, 20_000);
});

describe('LSP daemon entry lookup', () => {
  it('prefers the bundle next to the module, then the package bridge, and falls back to the bridge path', () => {
    const moduleDir = path.join(scratch, 'pkg', 'src', 'tools', 'lsp', 'daemon');
    const bridgeEntry = path.join(scratch, 'pkg', 'bridge', 'lsp-daemon.cjs');
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.mkdirSync(path.dirname(bridgeEntry), { recursive: true });
    const nextToModule = path.join(moduleDir, 'lsp-daemon.cjs');

    expect(resolveDaemonEntry(moduleDir)).toBe(bridgeEntry);

    fs.writeFileSync(bridgeEntry, '');
    expect(resolveDaemonEntry(moduleDir)).toBe(bridgeEntry);

    fs.writeFileSync(nextToModule, '');
    expect(resolveDaemonEntry(moduleDir)).toBe(nextToModule);
  });
});

describe('LSP daemon failure memo', () => {
  it('a daemon that never listens is started once, and the next call fails at once without a spawn or a wait', async () => {
    const paths = pathsIn('never-listens');
    let spawns = 0;
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        spawns += 1;
      },
    }));

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(spawns).toBe(1);

    const started = Date.now();
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(spawns).toBe(1);
  }, 20_000);

  it('a minute after a failed start, the next call tries the daemon again', async () => {
    const paths = pathsIn('retry');
    let spawns = 0;
    let clock = 0;
    const shared = new SharedLspDaemon(
      () => ({
        paths,
        entryPath: fileURLToPath(import.meta.url),
        spawnDaemon: () => {
          spawns += 1;
        },
      }),
      () => clock,
    );
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    clock += 60_000;
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(spawns).toBe(2);
  }, 30_000);

  it('a start that throws before connecting is retried once the memo window has passed', async () => {
    const paths = pathsIn('throws-once');
    const entryPath = fileURLToPath(import.meta.url);
    let clock = 0;
    let optionReads = 0;
    let spawns = 0;
    const shared = new SharedLspDaemon(
      () => {
        optionReads += 1;
        if (optionReads === 1) throw new Error('options broke');
        return {
          paths,
          entryPath,
          spawnDaemon: () => {
            spawns += 1;
            void serve(paths, [hoverTool()]);
          },
        };
      },
      () => clock,
    );

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    clock += 60_000;

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
    expect(spawns).toBe(1);
    await shared.close();
  }, 20_000);

  it('close during a pending start closes the connection that the start then yields', async () => {
    const paths = pathsIn('close-pending');
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        void serve(paths, [hoverTool()]);
      },
    }));

    const pending = shared.call('lsp_hover', { file: 'a.ts' }, CALLER);
    await shared.close();
    await pending.catch(() => undefined);

    expect(servers).toHaveLength(1);
    await until(() => servers[0].leaseCount() === 0);
  }, 20_000);

  it('a daemon whose pid is alive but whose socket does not answer fails at once on the next call, with no spawn', async () => {
    const paths = pathsIn('wedged');
    const stop = await listenWith(paths.socketPath, () => undefined);
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid }));
    let spawns = 0;
    const shared = new SharedLspDaemon(() => ({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => {
        spawns += 1;
      },
    }));
    try {
      await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toThrow(
        'alive but its socket does not answer',
      );
      const started = Date.now();
      await expect(shared.call('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(spawns).toBe(0);
    } finally {
      await stop();
    }
  }, 40_000);
});

describe('LSP daemon call switch', () => {
  it('callLspDaemon refuses to run while OMC_LSP_DAEMON is not 1, and starts nothing', async () => {
    delete process.env.OMC_LSP_DAEMON;

    await expect(callLspDaemon('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toThrow('OMC_LSP_DAEMON is not 1');
  });
});

describe('LSP tools switch', () => {
  it('with the switch unset, lspTools is the same table as the local tools', async () => {
    delete process.env.OMC_LSP_DAEMON;
    vi.resetModules();

    const lsp = await import('../../../lsp-tools.js');

    expect(lsp.lspTools).toBe(lsp.lspLocalTools);
  });

  it('with the switch on and the daemon unavailable, the local handler answers and one stderr line is written', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    vi.resetModules();
    const { LspDaemonUnavailableError: Unavailable } = await import('../client.js');
    vi.doMock('../ensure.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../ensure.js')>()),
      callLspDaemon: async () => {
        throw new Unavailable('bundle missing');
      },
    }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lsp = await import('../../../lsp-tools.js');
    type Handled = { name: string; handler: (args: Record<string, unknown>) => Promise<LspToolResult> };
    const wrapped = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_servers');
    const local = (lsp.lspLocalTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_servers');
    expect(wrapped).toBeDefined();
    expect(local).toBeDefined();

    const viaWrapper = await wrapped!.handler({});
    const viaLocal = await local!.handler({});
    await wrapped!.handler({});

    expect(viaWrapper).toEqual(viaLocal);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('LSP daemon unavailable');
    errorSpy.mockRestore();
    delete process.env.OMC_LSP_DAEMON;
  });
});

describe('LSP tools routed through the daemon', () => {
  type Handled = { name: string; handler: (args: Record<string, unknown>) => Promise<LspToolResult> };

  afterEach(() => {
    vi.doUnmock('../ensure.js');
  });

  async function routedHover(daemonCall: CallLspDaemon): Promise<Handled> {
    vi.doMock('../ensure.js', () => ({ callLspDaemon: daemonCall }));
    const lsp = await import('../../../lsp-tools.js');
    const hover = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_hover');
    expect(hover).toBeDefined();
    return hover as Handled;
  }

  it('a tool call goes to the daemon with its name, arguments, output settings and timeout, and the daemon result is returned', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_LSP_TIMEOUT_MS = '600000';
    delete process.env.OMC_GROUPED_OUTPUT;
    vi.resetModules();
    const daemonResult: LspToolResult = { content: [{ type: 'text', text: 'from the daemon' }] };
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => daemonResult);
    const hover = await routedHover(callLspDaemon);
    const args = { file: 'a.ts', line: 1, character: 0 };

    await expect(hover.handler(args)).resolves.toBe(daemonResult);

    expect(callLspDaemon).toHaveBeenCalledTimes(1);
    const [name, sentArgs, context, timeoutMs] = callLspDaemon.mock.calls[0];
    expect(name).toBe('lsp_hover');
    expect(sentArgs).toEqual(args);
    expect(context).toEqual({ cwd: process.cwd(), groupedOutput: false });
    // A daemon call may wait for a server start (the longest initialize timeout, 5 min for Kotlin) and then for one request.
    expect(timeoutMs).toBeGreaterThanOrEqual(2 * 600_000);
  });

  it('a routed call sends this session OMC_GROUPED_OUTPUT with the call', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_GROUPED_OUTPUT = '1';
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    const hover = await routedHover(callLspDaemon);

    await hover.handler({ file: 'a.ts', line: 1, character: 0 });

    expect(callLspDaemon.mock.calls[0][2]).toEqual({ cwd: process.cwd(), groupedOutput: true });
  });

  it('the daemon call timeout is capped at the longest timer the runtime accepts', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_LSP_TIMEOUT_MS = '2147483647';
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    const hover = await routedHover(callLspDaemon);

    await hover.handler({ file: 'a.ts', line: 1, character: 0 });

    expect(callLspDaemon.mock.calls[0][3]).toBe(2_147_483_647);
  });

  it('an error raised by the daemon tool propagates, and the local tool does not run again', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => {
      throw new Error('tool failed in the daemon');
    });
    const hover = await routedHover(callLspDaemon);

    // A local fallback would answer here; a rejection shows the error came from the daemon and was not retried locally.
    await expect(hover.handler({ file: 'a.ts', line: 1, character: 0 })).rejects.toThrow('tool failed in the daemon');
  });
});

describe('LSP daemon bundle', () => {
  it('the bundle from the build script starts, and --status reports the daemon as not reachable', () => {
    const bundle = path.join(REPO_ROOT, 'node_modules', '.cache', 'lsp-daemon-test', 'lsp-daemon.cjs');
    // A stale bundle from an earlier build must not pass the check.
    fs.rmSync(bundle, { force: true });
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-lsp-daemon.mjs'), bundle], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    expect(fs.existsSync(bundle)).toBe(true);

    const output = execFileSync(process.execPath, [bundle, '--status'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, XDG_RUNTIME_DIR: scratch },
    });

    expect(JSON.parse(output)).toMatchObject({ reachable: false, pid: null, pidAlive: false });
  }, 120_000);
});
