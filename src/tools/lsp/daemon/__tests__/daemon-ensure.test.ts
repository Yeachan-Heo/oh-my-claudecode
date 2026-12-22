import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { LspDaemonUnavailableError } from '../client.js';
import {
  assertSocketOwner,
  ensureLspDaemonConnection,
  newPipeName,
  resolveDaemonEntry,
  resolveLspDaemonPaths,
  SharedLspDaemon,
} from '../ensure.js';
import {
  CALLER,
  connections,
  hoverTool,
  listenWith,
  pathsIn,
  registerDaemonTestHooks,
  scratch,
  serve,
  servers,
  until,
} from './daemon-harness.js';

registerDaemonTestHooks();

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
    // Closing the listener unlinks only the path it was bound to, so the hard link stays as a socket nobody answers on.
    const boundPath = path.join(paths.dir, 'dead.sock');
    const stop = await listenWith(boundPath, () => undefined);
    fs.linkSync(boundPath, paths.socketPath);
    await stop();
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

  it('a pid record marked failed does not block a start while its process is alive', async () => {
    const paths = pathsIn('failed-live');
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid, failed: true }));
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

  it('a live pid without the failed mark blocks a start, spawns nothing, and keeps its pid file', async () => {
    const paths = pathsIn('live-unmarked');
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid }));
    let spawns = 0;

    await expect(
      ensureLspDaemonConnection({
        paths,
        entryPath: fileURLToPath(import.meta.url),
        spawnDaemon: () => {
          spawns += 1;
        },
      }),
    ).rejects.toThrow('alive but its socket does not answer');
    expect(spawns).toBe(0);
    expect(fs.existsSync(paths.pidPath)).toBe(true);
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

  it.runIf(process.platform !== 'win32')('resolves relative and empty PATH entries against the caller working directory', () => {
    const originalPath = process.env.PATH;
    const originalCwd = process.cwd();
    const dirA = path.join(scratch, 'path-cwd-a');
    const dirB = path.join(scratch, 'path-cwd-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    try {
      process.env.PATH = 'bin:/usr/bin:/bin';
      process.chdir(dirA);
      const relativeA = resolveLspDaemonPaths().socketPath;
      expect(resolveLspDaemonPaths().socketPath).toBe(relativeA);
      process.chdir(dirB);
      const relativeB = resolveLspDaemonPaths().socketPath;
      expect(relativeB).not.toBe(relativeA);

      process.env.PATH = ':/usr/bin';
      process.chdir(dirA);
      const emptyA = resolveLspDaemonPaths().socketPath;
      process.chdir(dirB);
      const emptyB = resolveLspDaemonPaths().socketPath;
      expect(emptyB).not.toBe(emptyA);

      process.env.PATH = '/opt/tools/bin:/usr/bin:/bin';
      process.chdir(dirA);
      const absoluteA = resolveLspDaemonPaths().socketPath;
      process.chdir(dirB);
      const absoluteB = resolveLspDaemonPaths().socketPath;
      expect(absoluteB).toBe(absoluteA);
    } finally {
      process.chdir(originalCwd);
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
