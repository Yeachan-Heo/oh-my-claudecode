import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { formatGroupedFiles } from '../../../grouped-file-output.js';
import { LSP_DAEMON_MAX_LINE_LENGTH, LineReader, type LspToolResult } from '../protocol.js';
import { LspDaemonConnection, LspDaemonUnavailableError } from '../client.js';
import { LSP_DAEMON_IDLE_MS, startLspDaemonServer, type LspDaemonTool } from '../server.js';
import {
  ensureLspDaemonConnection,
  readLspDaemonStatus,
  resolveLspDaemonPaths,
} from '../ensure.js';
import {
  CALLER,
  connect,
  hoverTool,
  listenWith,
  pathsIn,
  rawConnect,
  registerDaemonTestHooks,
  serve,
  until,
} from './daemon-harness.js';

registerDaemonTestHooks();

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

  it('unrefs an idle daemon socket and refs it while a call is pending', async () => {
    const paths = pathsIn('socket-ref');
    let release!: (result: LspToolResult) => void;
    const slow: LspDaemonTool = {
      name: 'lsp_slow',
      handler: () => new Promise<LspToolResult>((resolve) => {
        release = resolve;
      }),
    };
    await serve(paths, [slow]);
    const refSpy = vi.spyOn(net.Socket.prototype, 'ref');
    const unrefSpy = vi.spyOn(net.Socket.prototype, 'unref');
    try {
      const connection = await connect(paths);
      expect(unrefSpy).toHaveBeenCalled();

      refSpy.mockClear();
      unrefSpy.mockClear();
      const pending = connection.call('lsp_slow', {}, { context: CALLER });
      await until(() => release !== undefined);
      expect(refSpy).toHaveBeenCalled();

      unrefSpy.mockClear();
      release({ content: [{ type: 'text', text: 'done' }] });
      await pending;
      expect(unrefSpy).toHaveBeenCalled();
    } finally {
      refSpy.mockRestore();
      unrefSpy.mockRestore();
    }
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

    const error = await pending.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(LspDaemonUnavailableError);
    expect((error as LspDaemonUnavailableError).dispatched).toBe(true);
  });

  it('each call is answered with the output settings it carries, so two sessions on one daemon get their own output', async () => {
    const paths = pathsIn('output-context');
    const repo = path.resolve('repo-a');
    const other = path.resolve('repo-b');
    await serve(paths, [
      {
        name: 'lsp_shape',
        handler: async (_args, output) => ({
          content: [
            {
              type: 'text',
              text: output.groupedOutput
                ? formatGroupedFiles([{ file: path.join(output.cwd, 'src', 'a.ts'), body: 'A' }], { root: output.cwd })
                : `${path.join(output.cwd, 'src', 'a.ts')}:A`,
            },
          ],
        }),
      },
    ]);
    const connection = await connect(paths);

    const grouped = await connection.call('lsp_shape', {}, { context: { cwd: repo, groupedOutput: true } });
    const flat = await connection.call('lsp_shape', {}, { context: { cwd: other, groupedOutput: false } });

    expect(grouped.content[0].text).toBe(
      formatGroupedFiles([{ file: path.join(repo, 'src', 'a.ts'), body: 'A' }], { root: repo }),
    );
    expect(flat.content[0].text).toBe(`${path.join(other, 'src', 'a.ts')}:A`);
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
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

    await expect(connection.call('lsp_nothing', {}, { context: CALLER, timeoutMs: 2_000 })).rejects.toThrow(
      'returned no result',
    );
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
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
