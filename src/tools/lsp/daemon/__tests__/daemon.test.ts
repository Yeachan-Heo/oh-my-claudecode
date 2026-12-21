import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { encodeMessage, LineReader, type LspToolResult } from '../protocol.js';
import { LspDaemonConnection, LspDaemonUnavailableError } from '../client.js';
import { LSP_DAEMON_IDLE_MS, startLspDaemonServer, type LspDaemonServer, type LspDaemonTool } from '../server.js';
import {
  assertSocketOwner,
  closeLspDaemonConnection,
  ensureLspDaemonConnection,
  readLspDaemonStatus,
  resolveLspDaemonPaths,
  SharedLspDaemon,
  type LspDaemonPaths,
} from '../ensure.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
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

  it('a call lost after it was sent is not reported as an unavailable daemon, so the caller does not run it again', async () => {
    const paths = pathsIn('lost-in-flight');
    // Answers the attach, then drops the connection on the first call, as a daemon that dies while it runs a rename would.
    const stop = await listenWith(paths.socketPath, (socket) => {
      const lines = new LineReader();
      socket.on('data', (chunk: Buffer) => {
        for (const line of lines.push(chunk)) {
          const request = JSON.parse(line) as { id: string; method: string };
          if (request.method === 'attach') socket.write(encodeMessage({ id: request.id, result: { pid: 1 } }));
          else socket.destroy();
        }
      });
    });
    try {
      const connection = await connect(paths);
      const failure = await connection.call('lsp_rename', { file: 'a.ts' }, { cwd: '/work' }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(LspDaemonUnavailableError);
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

  it('a socket owned by another uid is refused', () => {
    const paths = pathsIn('foreign');
    const foreignUid = (process.getuid?.() ?? 0) + 1;

    expect(() => assertSocketOwner(paths.socketPath, () => ({ uid: foreignUid }))).toThrow(/belongs to uid/);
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

  it('the socket path changes with OMC_LSP_* and OMC_PYTHON_LSP settings and is stable otherwise', () => {
    delete process.env.OMC_PYTHON_LSP;
    process.env.OMC_LSP_IDLE_TIMEOUT_MS = '1000';
    const first = resolveLspDaemonPaths().socketPath;
    expect(resolveLspDaemonPaths().socketPath).toBe(first);

    process.env.OMC_LSP_IDLE_TIMEOUT_MS = '2000';
    expect(resolveLspDaemonPaths().socketPath).not.toBe(first);

    process.env.OMC_LSP_IDLE_TIMEOUT_MS = '1000';
    expect(resolveLspDaemonPaths().socketPath).toBe(first);
    process.env.OMC_PYTHON_LSP = 'basedpyright';
    expect(resolveLspDaemonPaths().socketPath).not.toBe(first);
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

    await expect(shared.call('lsp_hover', { file: 'a.ts' }, '/work')).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(spawns).toBe(1);

    const started = Date.now();
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, '/work')).rejects.toBeInstanceOf(LspDaemonUnavailableError);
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
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, '/work')).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    clock += 60_000;
    await expect(shared.call('lsp_hover', { file: 'a.ts' }, '/work')).rejects.toBeInstanceOf(LspDaemonUnavailableError);
    expect(spawns).toBe(2);
  }, 30_000);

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
      await expect(shared.call('lsp_hover', { file: 'a.ts' }, '/work')).rejects.toThrow(
        'alive but its socket does not answer',
      );
      const started = Date.now();
      await expect(shared.call('lsp_hover', { file: 'a.ts' }, '/work')).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(spawns).toBe(0);
    } finally {
      await stop();
    }
  }, 40_000);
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

  it.each([
    ['times out', 'LSP call lsp_servers timed out after 120000 ms'],
    ['is cancelled', 'LSP call lsp_servers cancelled'],
  ])('with the switch on, a daemon call that %s answers with an isError text result, not a throw', async (_case, message) => {
    process.env.OMC_LSP_DAEMON = '1';
    vi.resetModules();
    vi.doMock('../ensure.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../ensure.js')>()),
      callLspDaemon: async () => {
        throw new Error(message);
      },
    }));
    const lsp = await import('../../../lsp-tools.js');
    type Handled = { name: string; handler: (args: Record<string, unknown>) => Promise<LspToolResult> };
    const wrapped = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_servers');
    expect(wrapped).toBeDefined();

    const result = await wrapped!.handler({});

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: `Error in lsp_servers: ${message}` }]);
    delete process.env.OMC_LSP_DAEMON;
  });
});

describe('LSP daemon bundle', () => {
  it('the build script writes bridge/lsp-daemon.cjs', () => {
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-lsp-daemon.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });

    expect(fs.existsSync(path.join(REPO_ROOT, 'bridge', 'lsp-daemon.cjs'))).toBe(true);
  }, 120_000);
});
