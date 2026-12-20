import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as net from 'net';
import * as path from 'path';
import type { LspToolResult } from '../protocol.js';
import { LspDaemonUnavailableError } from '../client.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const harness = createDaemonTestHarness();
const { pathsIn, serve, connect, rawConnect, until } = harness;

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
      .call('lsp_hover', args, { cwd: '/work', signal: controller.signal })
      .then(
        () => undefined,
        (reason: unknown) => reason,
      );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(LspDaemonUnavailableError);
    expect((error as Error).message).toBe('LSP call lsp_hover cancelled');
    expect(controller.signal.aborted).toBe(true);
    expect(calls).toBe(0);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(calls).toBe(1);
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
      raw.send({ id: 'reuse-1', method: 'call', tool: 'lsp_hover', args: { which: 'old' } });
      await until(() => invocations === 1);
      raw.send({ id: 'reuse-1', method: 'cancel' });
      raw.send({ id: 'reuse-1', method: 'call', tool: 'lsp_hover', args: { which: 'new' } });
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
      const pendingGood = connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work', timeoutMs: 2_000 });
      const failed = connection.call('lsp_hover', { file: 'b.ts' }, { cwd: '/work', timeoutMs: 2_000 });
      const subsequent = connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work', timeoutMs: 2_000 });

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
