import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as net from 'net';
import * as path from 'path';
import {
  encodeMessage,
  LineReader,
  LSP_DAEMON_PROTOCOL_VERSION,
  type LspToolResult,
} from '../protocol.js';
import { LspDaemonUnavailableError } from '../client.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const harness = createDaemonTestHarness();
const { pathsIn, serve, connect, listenWith, rawConnect, until } = harness;

beforeEach(() => {
  harness.setup();
});

afterEach(async () => {
  await harness.cleanup();
});

describe('LSP daemon client call handling', () => {
  it('an abort triggered while serializing arguments rejects locally without executing the tool', async () => {
    const paths = pathsIn('abort-during-encode');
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
    const args = {
      file: 'a.ts',
      toJSON: () => {
        controller.abort();
        return { file: 'a.ts' };
      },
    };

    const error = await connection
      .call('lsp_hover', args, { context: { cwd: '/work', groupedOutput: false }, signal: controller.signal })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(LspDaemonUnavailableError);
    expect((error as Error).message).toBe('LSP call lsp_hover cancelled');
    expect(controller.signal.aborted).toBe(true);
    expect(calls).toBe(0);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(calls).toBe(1);
  });

  it.each(['abort', 'timeout'] as const)(
    'a late reply after %s abandonment is ignored while concurrent and subsequent calls succeed',
    async (mode) => {
      const paths = pathsIn(`late-reply-${mode}`);
      let peer: net.Socket | undefined;
      const calls: Array<{ id: string; args: Record<string, unknown> }> = [];
      const stop = await listenWith(paths.socketPath, (socket) => {
        peer = socket;
        const reader = new LineReader();
        socket.on('data', (chunk: Buffer) => {
          for (const line of reader.push(chunk)) {
            const request = JSON.parse(line) as {
              id: string;
              method: string;
              args?: Record<string, unknown>;
            };
            if (request.method === 'attach') {
              socket.write(
                encodeMessage({
                  id: request.id,
                  result: { pid: process.pid, protocol: LSP_DAEMON_PROTOCOL_VERSION },
                }),
              );
            } else if (request.method === 'call') {
              calls.push({ id: request.id, args: request.args ?? {} });
            }
          }
        });
      });
      try {
        const connection = await connect(paths);
        const controller = new AbortController();
        const abandoned = connection.call(
          'lsp_hover',
          { file: 'abandoned.ts' },
          {
            context: { cwd: '/work', groupedOutput: false },
            signal: mode === 'abort' ? controller.signal : undefined,
            timeoutMs: mode === 'timeout' ? 20 : undefined,
          },
        );
        const abandonedReason = abandoned.then(
          () => undefined,
          (reason: unknown) => reason,
        );
        await until(() => calls.length === 1);
        const concurrent = connection.call('lsp_hover', { file: 'concurrent.ts' }, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 });
        await until(() => calls.length === 2);
        if (mode === 'abort') controller.abort();

        const reason = await abandonedReason;
        expect(reason).toBeInstanceOf(Error);
        expect((reason as Error).message).toContain(mode === 'abort' ? 'cancelled' : 'timed out');
        peer!.write(
          encodeMessage({
            id: calls[0].id,
            result: { content: [{ type: 'text', text: 'late result' }] },
          }),
        );
        peer!.write(
          encodeMessage({
            id: calls[1].id,
            result: { content: [{ type: 'text', text: 'success concurrent.ts' }] },
          }),
        );
        await expect(concurrent).resolves.toEqual({
          content: [{ type: 'text', text: 'success concurrent.ts' }],
        });

        const subsequent = connection.call('lsp_hover', { file: 'subsequent.ts' }, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 });
        await until(() => calls.length === 3);
        peer!.write(
          encodeMessage({
            id: calls[2].id,
            result: { content: [{ type: 'text', text: 'success subsequent.ts' }] },
          }),
        );
        await expect(subsequent).resolves.toEqual({
          content: [{ type: 'text', text: 'success subsequent.ts' }],
        });
        expect(connection.isClosed).toBe(false);
      } finally {
        await stop();
      }
    },
  );

  it('a tool rejecting with a non-string Error message is answered as a per-call error', async () => {
    const paths = pathsIn('non-string-error-message');
    await serve(paths, [
      {
        name: 'lsp_bad_message',
        handler: async (): Promise<LspToolResult> => {
          throw Object.assign(new Error(), { message: 123 });
        },
      },
      {
        name: 'lsp_hover',
        handler: async (args: Record<string, unknown>): Promise<LspToolResult> => ({
          content: [{ type: 'text', text: `hover ${String(args.file)}` }],
        }),
      },
    ]);
    const connection = await connect(paths);

    const [failed, good] = await Promise.allSettled([
      connection.call('lsp_bad_message', {}, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 }),
      connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } }),
    ]);

    expect(failed.status).toBe('rejected');
    if (failed.status === 'rejected') {
      expect(failed.reason).not.toBeInstanceOf(LspDaemonUnavailableError);
      expect((failed.reason as Error).message).toBe('123');
    }
    expect(good).toEqual({
      status: 'fulfilled',
      value: { content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }] },
    });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('a cancelled invocation cannot complete a replacement that reuses its id', async () => {
    const paths = pathsIn('reused-cancelled-id');
    let releaseOld!: (result: LspToolResult) => void;
    let releaseNew!: (result: LspToolResult) => void;
    const oldGate = new Promise<LspToolResult>((resolve) => {
      releaseOld = resolve;
    });
    const newGate = new Promise<LspToolResult>((resolve) => {
      releaseNew = resolve;
    });
    let invocations = 0;
    await serve(paths, [
      {
        name: 'lsp_hover',
        handler: async (args: Record<string, unknown>): Promise<LspToolResult> => {
          invocations += 1;
          return args.which === 'old' ? oldGate : newGate;
        },
      },
    ]);
    const raw = await rawConnect(paths.socketPath);
    try {
      raw.send({ id: 'attach-1', method: 'attach' });
      expect((await raw.next()).id).toBe('attach-1');
      raw.send({ id: 'reuse-1', method: 'call', tool: 'lsp_hover', args: { which: 'old' }, context: { cwd: '/work', groupedOutput: false } });
      await until(() => invocations === 1);
      raw.send({ id: 'reuse-1', method: 'cancel' });
      raw.send({ id: 'reuse-1', method: 'call', tool: 'lsp_hover', args: { which: 'new' }, context: { cwd: '/work', groupedOutput: false } });
      await until(() => invocations === 2);

      releaseOld({ content: [{ type: 'text', text: 'old result' }] });
      for (let tick = 0; tick < 5; tick++) await new Promise<void>((resolve) => setImmediate(resolve));
      releaseNew({ content: [{ type: 'text', text: 'new result' }] });

      expect(await raw.next()).toEqual({
        id: 'reuse-1',
        result: { content: [{ type: 'text', text: 'new result' }] },
      });
    } finally {
      raw.socket.destroy();
    }
  });

  it('a synchronous write failure rejects one call as unavailable and keeps other calls working', async () => {
    const paths = pathsIn('write-failure');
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
    const socket = (connection as unknown as { socket: net.Socket }).socket;
    const originalWrite = socket.write.bind(socket);
    let writes = 0;
    const writeSpy = vi.spyOn(socket, 'write').mockImplementation(((
      chunk: unknown,
      ...args: unknown[]
    ) => {
      writes += 1;
      if (writes === 2) throw new Error('write failed');
      return (originalWrite as (...writeArgs: unknown[]) => boolean)(chunk, ...args);
    }) as typeof socket.write);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pendingGood = connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 });
      const failed = connection.call('lsp_hover', { file: 'b.ts' }, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 });
      const subsequent = connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false }, timeoutMs: 2_000 });

      const error = await failed.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(LspDaemonUnavailableError);
      expect((error as Error).message).toContain('cannot send LSP call: write failed');
      await expect(pendingGood).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
      await expect(subsequent).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
      expect(writes).toBe(3);
      expect(calls).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      writeSpy.mockRestore();
    }
  });
});
