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
    const a = await first.call('lsp_hover', args, { context: { cwd: '/work', groupedOutput: false } });
    const b = await second.call('lsp_hover', args, { context: { cwd: '/work', groupedOutput: false } });

    expect(a.content[0].text).toBe(b.content[0].text);
    expect(starts).toBe(1);
  });

  it('resolves relative file arguments against the client working directory', async () => {
    const paths = pathsIn('cwd');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);

    const result = await connection.call('lsp_hover', { file: 'rel.ts' }, { context: { cwd: '/work', groupedOutput: false } });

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

    const pending = connection.call('lsp_hover', {}, { context: { cwd: '/work', groupedOutput: false }, signal: controller.signal });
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
      .call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false }, signal: controller.signal })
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

    await expect(connection.call('lsp_hover', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 50 })).rejects.toThrow(
      'timed out after 50 ms',
    );
  });

  it('an unknown tool name is an error response', async () => {
    const paths = pathsIn('unknown');
    await serve(paths, [hoverTool()]);
    const connection = await connect(paths);

    await expect(connection.call('nope', {}, { context: { cwd: '/work', groupedOutput: false } })).rejects.toThrow('Unknown LSP tool: nope');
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

    raw.send({ id: 'slow-1', method: 'call', tool: 'lsp_slow', args: {}, context: { cwd: '/work', groupedOutput: false } });
    await until(() => held.release !== undefined);
    raw.send({ id: 'slow-1', method: 'cancel' });
    // The daemon reads its input in order, so this reply proves the cancel was handled before the slow tool finishes.
    raw.send({ id: 'hover-0', method: 'call', tool: 'lsp_hover', args: { file: '/work/a.ts' }, context: { cwd: '/work', groupedOutput: false } });
    expect((await raw.next()).id).toBe('hover-0');

    held.release?.({ content: [{ type: 'text', text: 'late' }] });
    raw.send({ id: 'hover-1', method: 'call', tool: 'lsp_hover', args: { file: '/work/a.ts' }, context: { cwd: '/work', groupedOutput: false } });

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
    const pending = connection.call('lsp_hover', {}, { context: { cwd: '/work', groupedOutput: false } });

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

    raw.send({ id: 'call-1', method: 'call', tool: 'lsp_hover', args: {}, context: { cwd: '/work', groupedOutput: false } });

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

    await expect(connection.call('lsp_circular', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 })).rejects.toThrow(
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

    await expect(connection.call('lsp_nothing', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 })).rejects.toThrow(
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
      connection.call('lsp_throwing_json', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 30_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 30_000 }),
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
      connection.call('lsp_huge', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 30_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 30_000 }),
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
        { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 30_000 },
      ),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 30_000 }),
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
      context: { cwd, groupedOutput: false },
    }).length;
    const normalizedPrefix = path.resolve(cwd, 'x').length - 1;
    const relative = 'x'.repeat(LSP_DAEMON_MAX_LINE_LENGTH - baseLength);
    expect(normalizedPrefix).toBeGreaterThan(0);
    const args = { file: 'a.ts', toJSON: () => ({ file: relative }) };

    const [huge, small] = await Promise.allSettled([
      connection.call('lsp_hover', args, { context: { cwd, groupedOutput: false }, timeoutMs: 30_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd, groupedOutput: false }, timeoutMs: 30_000 }),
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd, groupedOutput: false } })).resolves.toEqual({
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
});
