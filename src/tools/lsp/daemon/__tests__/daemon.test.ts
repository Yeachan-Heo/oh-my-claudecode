import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { formatGroupedFiles, type OutputContext } from '../../../grouped-file-output.js';
import { LSP_DAEMON_MAX_LINE_LENGTH, LineReader, type LspToolResult } from '../protocol.js';
import { LspDaemonConnection, LspDaemonUnavailableError } from '../client.js';
import { LSP_DAEMON_IDLE_MS, startLspDaemonServer, type LspDaemonServer, type LspDaemonTool } from '../server.js';
import {
  assertSocketOwner,
  callLspDaemon,
  closeLspDaemonConnection,
  ensureLspDaemonConnection,
  newPipeName,
  readLspDaemonStatus,
  resolveDaemonEntry,
  resolveLspDaemonPaths,
  SharedLspDaemon,
  type LspDaemonPaths,
} from '../ensure.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));

type CallLspDaemon = (
  tool: string,
  args: Record<string, unknown>,
  context: OutputContext,
  timeoutMs?: number,
) => Promise<LspToolResult>;
// The output settings of a caller that is not grouped, in /work.
const CALLER: OutputContext = { cwd: '/work', groupedOutput: false };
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

async function serve(paths: LspDaemonPaths, tools: LspDaemonTool[], onExit?: () => void): Promise<LspDaemonServer> {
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
  vi.doUnmock('../ensure.js');
  await closeLspDaemonConnection();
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

  it('the socket path changes with OMC_PYTHON_LSP, so sessions with different Python backends use different daemons', () => {
    delete process.env.OMC_PYTHON_LSP;
    const tyBackend = resolveLspDaemonPaths().socketPath;

    process.env.OMC_PYTHON_LSP = 'basedpyright';
    expect(resolveLspDaemonPaths().socketPath).not.toBe(tyBackend);
  });

  it('the socket path changes with PATH, so sessions with different executable search paths use different daemons', () => {
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${originalPath ?? ''}:/opt/venv-a/bin`;
      const first = resolveLspDaemonPaths().socketPath;
      expect(resolveLspDaemonPaths().socketPath).toBe(first);

      process.env.PATH = `${originalPath ?? ''}:/opt/venv-b/bin`;
      expect(resolveLspDaemonPaths().socketPath).not.toBe(first);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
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

  it('does not fall back to the local write tool when the daemon connection is lost after dispatch', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_LSP_APPLY = '1';
    vi.resetModules();
    const { LspDaemonUnavailableError: Unavailable } = await import('../client.js');
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => {
      throw new Unavailable('LSP daemon connection closed', true);
    });
    vi.doMock('../ensure.js', () => ({ callLspDaemon }));
    const lsp = await import('../../../lsp-tools.js');
    const replace = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_replace_symbol');
    expect(replace).toBeDefined();

    await expect(replace!.handler({ file: 'a.ts', symbol: 'add', new_body: 'function add() {}' })).rejects.toThrow(
      'LSP daemon connection closed',
    );
    expect(callLspDaemon).toHaveBeenCalledTimes(1);
  });

  it('gives lsp_diagnostics_directory its own whole-scan timeout', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    vi.doMock('../ensure.js', () => ({ callLspDaemon }));
    const lsp = await import('../../../lsp-tools.js');
    const directory = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_diagnostics_directory');
    expect(directory).toBeDefined();

    await directory!.handler({ directory: '/work' });

    expect(callLspDaemon).toHaveBeenCalledTimes(1);
    expect(callLspDaemon.mock.calls[0][3]).toBe(30 * 60 * 1000);
  });

  it('gives lsp_diagnostics a budget that includes opening the document and its full push-diagnostics wait', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    delete process.env.OMC_LSP_TIMEOUT_MS;
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    vi.doMock('../ensure.js', () => ({ callLspDaemon }));
    const lsp = await import('../../../lsp-tools.js');
    const diagnostics = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_diagnostics');
    expect(diagnostics).toBeDefined();

    await diagnostics!.handler({ file: 'a.ts' });

    const { DEFAULT_LSP_REQUEST_TIMEOUT_MS, LSP_DOCUMENT_OPEN_SETTLE_MS, LSP_SERVERS } = await import('../../../lsp/index.js');
    const longestStart = Math.max(
      DEFAULT_LSP_REQUEST_TIMEOUT_MS,
      ...Object.values(LSP_SERVERS).map((server) => server.initializeTimeoutMs ?? 0),
    );
    const waitAfterStart = Math.max(DEFAULT_LSP_REQUEST_TIMEOUT_MS, lsp.LSP_DIAGNOSTICS_WAIT_MS);
    expect(longestStart).toBeGreaterThanOrEqual(5 * 60 * 1000);
    expect(callLspDaemon).toHaveBeenCalledTimes(1);
    expect(callLspDaemon.mock.calls[0][3]).toBe(longestStart + LSP_DOCUMENT_OPEN_SETTLE_MS + waitAfterStart);
    expect(callLspDaemon.mock.calls[0][3]).toBeGreaterThan(longestStart + DEFAULT_LSP_REQUEST_TIMEOUT_MS);
  });

  it('gives lsp_replace_symbol a budget covering its outline request, document opens and post-write diagnostics wait', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_LSP_APPLY = '1';
    delete process.env.OMC_LSP_TIMEOUT_MS;
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    vi.doMock('../ensure.js', () => ({ callLspDaemon }));
    const lsp = await import('../../../lsp-tools.js');
    const replace = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_replace_symbol');
    expect(replace).toBeDefined();

    await replace!.handler({ file: 'a.ts', symbol: 'add', new_body: 'function add() {}' });

    const { DEFAULT_LSP_REQUEST_TIMEOUT_MS, LSP_DOCUMENT_OPEN_SETTLE_MS, LSP_SERVERS } = await import('../../../lsp/index.js');
    const longestStart = Math.max(
      DEFAULT_LSP_REQUEST_TIMEOUT_MS,
      ...Object.values(LSP_SERVERS).map((server) => server.initializeTimeoutMs ?? 0),
    );
    const diagnosticsWait = Math.max(DEFAULT_LSP_REQUEST_TIMEOUT_MS, lsp.LSP_DIAGNOSTICS_WAIT_MS);
    expect(callLspDaemon).toHaveBeenCalledTimes(1);
    expect(callLspDaemon.mock.calls[0][3]).toBe(
      longestStart + 2 * LSP_DOCUMENT_OPEN_SETTLE_MS + DEFAULT_LSP_REQUEST_TIMEOUT_MS + diagnosticsWait,
    );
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
