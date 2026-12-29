import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { getRuntimeDir, getSessionLockPath } from '../../../python-repl/paths.js';
import { LspDaemonConnection, LspDaemonUnavailableError } from '../client.js';
import { startLspDaemonServer, withPidClaimLock, type LspDaemonServer } from '../server.js';
import {
  assertSocketOwner,
  ensureLspDaemonConnection,
  newPipeName,
  resolveDaemonEntry,
  resolveLspDaemonPaths,
} from '../ensure.js';
import {
  connect,
  connections,
  hoverTool,
  installDaemonTestHooks,
  listenWith,
  pathsIn,
  scratchDir,
  serve,
  servers,
  until,
} from './daemon-discovery-helpers.js';
import { CALLER } from './daemon-test-helpers.js';

const mocks = vi.hoisted(() => ({
  staleGate: null as { pid: number; entered: () => void; wait: Promise<void> } | null,
}));

vi.mock('../../../python-repl/session-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../python-repl/session-lock.js')>();
  return {
    ...actual,
    isProcessAlive: vi.fn(async (pid: number, startTime?: number) => {
      const gate = mocks.staleGate;
      if (gate && gate.pid === pid) {
        mocks.staleGate = null;
        gate.entered();
        await gate.wait;
        return false;
      }
      return actual.isProcessAlive(pid, startTime);
    }),
  };
});

installDaemonTestHooks();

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
    // A child binds the socket and SIGKILLs itself, so the socket file stays with no listener behind it, as after a crash.
    const crashed = spawnSync(process.execPath, ['-e', "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", paths.socketPath]);
    expect(crashed.signal).toBe('SIGKILL');
    expect(fs.lstatSync(paths.socketPath).isSocket()).toBe(true);

    await serve(paths, [hoverTool()]);

    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: 'hover /work/a.ts' }],
    });
  });

  it('concurrent starts reclaiming one stale pid file leave the winner pid file intact', async () => {
    const paths = pathsIn('concurrent-crashed');
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: 2_000_000_000, startTime: 1, protocol: 1 }), { mode: 0o600 });

    const results = await Promise.allSettled([
      startLspDaemonServer({ socketPath: paths.socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
      startLspDaemonServer({ socketPath: paths.socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ]);
    for (const result of results) {
      if (result.status === 'fulfilled') servers.push(result.value);
    }

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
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

  it('discovery serializes stale pid cleanup with a direct daemon start', async () => {
    const paths = pathsIn('discovery-vs-direct');
    const stalePid = 2_000_000_000;
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: stalePid, startTime: 1, protocol: 1 }), { mode: 0o600 });
    fs.writeFileSync(paths.socketPath, '');

    let releaseGate!: () => void;
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    const wait = new Promise<void>((resolve) => { releaseGate = resolve; });
    mocks.staleGate = { pid: stalePid, entered: signalEntered, wait };

    const discovery = ensureLspDaemonConnection({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      spawnDaemon: () => undefined,
    });
    await entered;

    let directSettled = false;
    const direct = startLspDaemonServer({
      socketPath: paths.socketPath,
      pidPath: paths.pidPath,
      tools: [hoverTool()],
    });
    const trackedDirect = direct.then(
      (server) => {
        directSettled = true;
        servers.push(server);
        return server;
      },
      (error) => {
        directSettled = true;
        throw error;
      },
    );

    // A direct start must wait for the pid-claim gate instead of publishing a record that discovery could unlink.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const settledBeforeRelease = directSettled;

    releaseGate();
    const [connection] = await Promise.all([discovery, trackedDirect]);
    connections.push(connection);

    expect(settledBeforeRelease).toBe(false);
    expect(directSettled).toBe(true);
    expect(connection.pid).toBe(process.pid);
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
  }, 20_000);

  it('a first-time daemon start waits for the pid-claim gate before publishing its pid file', async () => {
    const paths = pathsIn('first-claim-gate');
    let releaseLock: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let holder: Promise<void> | undefined;
    await new Promise<void>((entered) => {
      holder = withPidClaimLock(paths.pidPath, async () => {
        entered();
        await released;
      });
    });

    let settled = false;
    let server: LspDaemonServer | undefined;
    const start = startLspDaemonServer({
      socketPath: paths.socketPath,
      pidPath: paths.pidPath,
      tools: [hoverTool()],
    }).then(
      (started) => {
        settled = true;
        server = started;
        servers.push(started);
        return started;
      },
      (error) => {
        settled = true;
        throw error;
      },
    );

    let settledBeforeRelease = true;
    let pidBeforeRelease = true;
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      settledBeforeRelease = settled;
      pidBeforeRelease = fs.existsSync(paths.pidPath);
    } finally {
      releaseLock();
      await holder;
    }
    await start;

    expect(settledBeforeRelease).toBe(false);
    expect(pidBeforeRelease).toBe(false);
    expect(server).toBeDefined();
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).pid).toBe(process.pid);
  }, 20_000);

  it('a pipe start follows the endpoint recorded by the winning daemon', async () => {
    const paths = pathsIn('pipe-winner');
    const winnerEndpoint = path.join(paths.dir, 'winner.sock');
    const losingEndpoint = path.join(paths.dir, 'loser.sock');

    const connection = await ensureLspDaemonConnection({
      paths,
      entryPath: fileURLToPath(import.meta.url),
      nextPipeName: () => losingEndpoint,
      spawnDaemon: () => {
        void serve({ ...paths, socketPath: winnerEndpoint }, [hoverTool()]).catch(() => undefined);
      },
    });
    connections.push(connection);

    expect(connection.pid).toBe(process.pid);
    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')).socketPath).toBe(winnerEndpoint);
  }, 20_000);

  it('the default detached launcher starts the bundled daemon, attaches, and stops it', async () => {
    const paths = pathsIn('detached-bundle');
    const bundle = path.join(scratchDir(), 'lsp-daemon.cjs');
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../');
    const build = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'build-lsp-daemon.mjs'), bundle], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(build.status, build.stderr).toBe(0);

    const connection = await ensureLspDaemonConnection({ paths, entryPath: bundle });
    connections.push(connection);
    const pid = connection.pid;
    try {
      expect(pid).not.toBe(process.pid);
      const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as { pid?: number; socketPath?: string };
      expect(record.pid).toBe(pid);
      if (process.platform === 'win32') {
        expect(record.socketPath).toMatch(/^\\\\\.\\pipe\\omc-lsp-daemon-[0-9a-f]{32}$/);
      } else {
        expect(record.socketPath).toBe(paths.socketPath);
      }

      const result = await connection.call('lsp_servers', {}, { context: { ...CALLER, cwd: scratchDir() } });
      expect(result.content[0]?.text).toMatch(/### (Installed|Not Installed):/);

      connection.close();
      process.kill(pid, 'SIGTERM');
      if (process.platform !== 'win32') {
        await until(() => !fs.existsSync(paths.pidPath) && !fs.existsSync(paths.socketPath));
      }
      await until(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
      if (process.platform === 'win32') {
        // Windows terminates the process without running POSIX signal handlers.
        fs.rmSync(paths.pidPath, { force: true });
      }
    } finally {
      connection.close();
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already stopped.
      }
      if (process.platform === 'win32') fs.rmSync(paths.pidPath, { force: true });
    }
  }, 30_000);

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
      ).rejects.toThrow(/not a (real|private) directory owned by this user/);
    } finally {
      getuid.mockRestore();
    }
    expect(spawns).toBe(0);
  });

  it.runIf(process.platform !== 'win32')('a daemon directory that is a symlink is refused, and nothing is spawned', async () => {
    const real = path.join(scratchDir(), 'real-dir');
    fs.mkdirSync(real, { mode: 0o700 });
    const link = path.join(scratchDir(), 'link-dir');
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

  it('the socket path changes with OMC_PYTHON_LSP', () => {
    const defaultPath = resolveLspDaemonPaths().socketPath;
    process.env.OMC_PYTHON_LSP = 'basedpyright';
    expect(resolveLspDaemonPaths().socketPath).not.toBe(defaultPath);
  });

  it('the socket path changes with the executable-search environment', () => {
    const defaultPath = resolveLspDaemonPaths().socketPath;
    process.env.PATH = `${process.env.PATH ?? ''}${path.delimiter}${path.join(scratchDir(), 'bin')}`;
    const withPath = resolveLspDaemonPaths().socketPath;
    expect(withPath).not.toBe(defaultPath);

    process.env.PATHEXT = '.EXE;.CMD';
    expect(resolveLspDaemonPaths().socketPath).not.toBe(withPath);
  });

  it.runIf(process.platform === 'linux')('the fallback runtime root, daemon files and start lock are per user', () => {
    delete process.env.XDG_RUNTIME_DIR;
    // The root is created and must be owned by the running uid (a faked uid is refused), so the real uid is expected.
    const runtimeDir = getRuntimeDir();
    expect(runtimeDir).toBe(path.join('/tmp', `omc-${process.getuid?.()}`, 'runtime'));
    const paths = resolveLspDaemonPaths();
    expect(paths.dir.startsWith(runtimeDir + path.sep)).toBe(true);
    expect(getSessionLockPath(`lsp-daemon-${path.basename(paths.socketPath)}`).startsWith(runtimeDir + path.sep)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('the socket path stays within the Unix-domain pathname limit', () => {
    const longRuntime = path.join(scratchDir(), 'runtime-' + 'x'.repeat(80));
    fs.mkdirSync(longRuntime, { mode: 0o700 });
    fs.chmodSync(longRuntime, 0o700);
    process.env.XDG_RUNTIME_DIR = longRuntime;

    const paths = resolveLspDaemonPaths();

    expect(Buffer.byteLength(paths.socketPath, 'utf8')).toBeLessThanOrEqual(100);
    expect(paths.dir.startsWith(path.join('/tmp', `omc-${process.getuid?.() ?? ''}`))).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('long runtime roots get distinct fallback daemon endpoints', () => {
    const makeRuntime = (suffix: string): string => {
      const dir = path.join(scratchDir(), `runtime-${suffix}-` + 'x'.repeat(80));
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      return dir;
    };

    process.env.XDG_RUNTIME_DIR = makeRuntime('a');
    const first = resolveLspDaemonPaths();
    process.env.XDG_RUNTIME_DIR = makeRuntime('b');
    const second = resolveLspDaemonPaths();

    expect(Buffer.byteLength(first.socketPath, 'utf8')).toBeLessThanOrEqual(100);
    expect(Buffer.byteLength(second.socketPath, 'utf8')).toBeLessThanOrEqual(100);
    expect(first.socketPath).not.toBe(second.socketPath);
    expect(first.pidPath).not.toBe(second.pidPath);
  });
});

describe('LSP daemon entry lookup', () => {
  it('prefers the bundle next to the module, then the package bridge, and falls back to the bridge path', () => {
    const moduleDir = path.join(scratchDir(), 'pkg', 'src', 'tools', 'lsp', 'daemon');
    const bridgeEntry = path.join(scratchDir(), 'pkg', 'bridge', 'lsp-daemon.cjs');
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
