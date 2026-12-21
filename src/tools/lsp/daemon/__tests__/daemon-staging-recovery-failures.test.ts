import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { startLspDaemonServer, LSP_DAEMON_IDLE_MS, LSP_DAEMON_STOP_RETRY_MS } from '../server.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const cryptoControl = vi.hoisted(() => ({ bytes: [] as number[] }));
const fsControl = vi.hoisted(() => ({
  failRm: new Map<string, Error>(),
  failLink: new Map<string, Error>(),
  failLstat: new Map<string, { error: Error; occurrence: number; seen: number }>(),
  failTempWrite: undefined as { path: string; occurrence: number; seen: number } | undefined,
  failTempRename: undefined as
    | { from: string; to: string; occurrence: number; seen: number }
    | undefined,
  recordPidPath: undefined as string | undefined,
  pidWrites: [] as unknown[],
}));
const lockControl = vi.hoisted(() => ({ failShutdown: 0 }));

vi.mock('crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('crypto')>();
  return {
    ...actual,
    randomBytes: ((size: number) => {
      const value = cryptoControl.bytes.shift();
      return value === undefined ? actual.randomBytes(size) : Buffer.alloc(size, value);
    }) as typeof actual.randomBytes,
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      const entryPath = String(args[0]);
      const failure = fsControl.failRm.get(entryPath);
      if (failure) {
        fsControl.failRm.delete(entryPath);
        throw failure;
      }
      return actual.rmSync(...args);
    }) as typeof actual.rmSync,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      const entry = String(args[0]);
      const failure = fsControl.failLstat.get(entry);
      if (failure) {
        failure.seen += 1;
        if (failure.seen >= failure.occurrence) {
          fsControl.failLstat.delete(entry);
          throw failure.error;
        }
      }
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    linkSync: ((...args: Parameters<typeof actual.linkSync>) => {
      const target = String(args[1]);
      const failure = fsControl.failLink.get(target);
      if (failure) {
        fsControl.failLink.delete(target);
        throw failure;
      }
      return actual.linkSync(...args);
    }) as typeof actual.linkSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      const entryPath = String(args[0]);
      const failure = fsControl.failTempWrite;
      if (failure && entryPath === failure.path) {
        failure.seen += 1;
        if (failure.seen === failure.occurrence) {
          throw Object.assign(new Error('pid record update failed'), { code: 'EIO' });
        }
      }
      const recordPath = fsControl.recordPidPath;
      if (recordPath && entryPath === `${recordPath}.${process.pid}.tmp`) {
        fsControl.pidWrites.push(JSON.parse(String(args[1])));
      }
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      const from = String(args[0]);
      const to = String(args[1]);
      const failure = fsControl.failTempRename;
      if (failure && from === failure.from && to === failure.to) {
        failure.seen += 1;
        if (failure.seen === failure.occurrence) {
          throw Object.assign(new Error('pid record update failed'), { code: 'EIO' });
        }
      }
      return actual.renameSync(...args);
    }) as typeof actual.renameSync,
  };
});

vi.mock('../../../../team/process-identity-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../team/process-identity-lock.js')>();
  return {
    ...actual,
    withProcessIdentityFileLock: (async (
      ...args: Parameters<typeof actual.withProcessIdentityFileLock>
    ) => {
      if (lockControl.failShutdown > 0) {
        lockControl.failShutdown -= 1;
        throw new Error('process_identity_lock_timeout');
      }
      return actual.withProcessIdentityFileLock(...args);
    }) as typeof actual.withProcessIdentityFileLock,
  };
});

const harness = createDaemonTestHarness();
const { pathsIn, hoverTool, serve, connect, until } = harness;

async function createStaleSocket(entryPath: string): Promise<{ dev: number; ino: number }> {
  // entryPath already fits the Unix pathname limit, so a short fixture name keeps this temporary bind inside it too.
  const tempPath = path.join(path.dirname(entryPath), '.s');
  fs.rmSync(tempPath, { force: true });
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(tempPath, resolve);
  });
  fs.renameSync(tempPath, entryPath);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const stat = fs.lstatSync(entryPath);
  return { dev: stat.dev, ino: stat.ino };
}

function lockArtifacts(socketPath: string): string[] {
  return fs
    .readdirSync(path.dirname(path.resolve(socketPath)))
    .filter((name) => name.startsWith('.omc-lsp-start-'));
}

beforeEach(() => {
  cryptoControl.bytes = [];
  fsControl.failRm.clear();
  fsControl.failLink.clear();
  fsControl.failLstat.clear();
  fsControl.failTempWrite = undefined;
  fsControl.failTempRename = undefined;
  fsControl.recordPidPath = undefined;
  fsControl.pidWrites = [];
  lockControl.failShutdown = 0;
  harness.setup();
});

afterEach(async () => {
  cryptoControl.bytes = [];
  fsControl.failRm.clear();
  fsControl.failLink.clear();
  fsControl.failLstat.clear();
  fsControl.failTempWrite = undefined;
  fsControl.failTempRename = undefined;
  fsControl.recordPidPath = undefined;
  fsControl.pidWrites = [];
  lockControl.failShutdown = 0;
  await harness.cleanup();
});

describe.skipIf(process.platform === 'win32')('LSP daemon stale staging recovery failures', () => {
  async function staleState(name: string) {
    const paths = pathsIn(name);
    const socketPath = path.join(paths.dir, 'ss');
    const stalePath = path.join(paths.dir, '.0');
    fs.mkdirSync(paths.dir, { recursive: true });
    const identity = await createStaleSocket(stalePath);
    const staleRecord = {
      pid: 2_000_000_000,
      startTime: 1,
      protocol: 1,
      staging: { path: stalePath, ...identity },
    };
    fs.writeFileSync(paths.pidPath, JSON.stringify(staleRecord), { mode: 0o600 });
    return { paths, socketPath, stalePath, staleRecord, identity };
  }

  it('rejects and restores stale metadata when stale staging removal fails', async () => {
    const { paths, socketPath, stalePath, staleRecord, identity } =
      await staleState('reclaim-removal-failure');
    fsControl.failRm.set(stalePath, Object.assign(new Error('staging removal failed'), { code: 'EIO' }));
    cryptoControl.bytes = [0];

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('staging removal failed');

    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8'))).toEqual(staleRecord);
    expect(fs.lstatSync(stalePath).ino).toBe(identity.ino);
    expect(lockArtifacts(socketPath)).toEqual([]);

    cryptoControl.bytes = [0];
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it.each(['write', 'rename'] as const)(
    'preserves the stale record when the initial claim replacement %s fails',
    async (operation) => {
      const { paths, socketPath, stalePath, staleRecord, identity } = await staleState(
        `claim-${operation}-failure`,
      );
      const tempPath = `${paths.pidPath}.${process.pid}.tmp`;
      if (operation === 'write') {
        fsControl.failTempWrite = { path: tempPath, occurrence: 1, seen: 0 };
      } else {
        fsControl.failTempRename = {
          from: tempPath,
          to: paths.pidPath,
          occurrence: 1,
          seen: 0,
        };
      }
      cryptoControl.bytes = [0];

      await expect(
        startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
      ).rejects.toThrow('pid record update failed');

      expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8'))).toEqual(staleRecord);
      expect(fs.lstatSync(stalePath).ino).toBe(identity.ino);
      expect(fs.existsSync(tempPath)).toBe(false);
      expect(fs.readdirSync(paths.dir).sort()).toEqual(['.0', path.basename(paths.pidPath)].sort());
      expect(lockArtifacts(socketPath)).toEqual([]);

      fsControl.failTempWrite = undefined;
      fsControl.failTempRename = undefined;
      cryptoControl.bytes = [0];
      await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
      const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
    },
  );

  it('persists the inherited staging record so an interrupted takeover stays reclaimable', async () => {
    const { paths, socketPath, stalePath, staleRecord } = await staleState('interrupted-takeover');
    fsControl.recordPidPath = paths.pidPath;
    fsControl.failRm.set(
      stalePath,
      Object.assign(new Error('staging removal failed'), { code: 'EIO' }),
    );
    cryptoControl.bytes = [0];

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('staging removal failed');

    // The claim is the first pid write, and it already carries the staging socket this takeover has yet to reclaim.
    const claimWrite = fsControl.pidWrites[0] as { pid?: unknown; staging?: unknown };
    expect(claimWrite.pid).toBe(process.pid);
    expect(claimWrite.staging).toEqual(staleRecord.staging);

    // A process killed right after that claim leaves its dead pid beside the inherited staging record.
    fs.writeFileSync(
      paths.pidPath,
      JSON.stringify({ ...claimWrite, pid: 2_000_000_001 }),
      { mode: 0o600 },
    );
    fsControl.failRm.clear();
    fsControl.recordPidPath = undefined;
    cryptoControl.bytes = [0];

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()]);

    // Reclaiming the stale socket frees its name for this daemon's own staging socket; a leaked entry would force another name.
    const reclaimed = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as { staging?: { path?: string } };
    expect(reclaimed.staging?.path).toBe(path.resolve(stalePath));
    expect(fs.readdirSync(paths.dir).sort()).toEqual(
      ['.0', path.basename(paths.pidPath), 'ss'].sort(),
    );
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('keeps shutdown retryable after a directory-lock failure', async () => {
    const paths = pathsIn('shutdown-lock-failure');
    const onExit = vi.fn();
    const server = await serve(paths, [hoverTool()], onExit);

    lockControl.failShutdown = 1;
    await expect(server.close()).rejects.toThrow('process_identity_lock_timeout');

    expect(onExit).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.pidPath)).toBe(true);
    expect(fs.existsSync(paths.socketPath)).toBe(true);

    await server.close();

    expect(onExit).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(lockArtifacts(paths.socketPath)).toEqual([]);

    await server.close();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('retries an idle shutdown that failed on the directory lock', async () => {
    const paths = pathsIn('idle-lock-failure');
    const onExit = vi.fn();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await serve(paths, [hoverTool()], onExit);
    const connection = await connect(paths);
    await until(() => server.leaseCount() === 1);
    lockControl.failShutdown = 1;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    connection.close();
    await until(() => server.leaseCount() === 0);
    vi.advanceTimersByTime(LSP_DAEMON_IDLE_MS);
    await until(() => errorLog.mock.calls.length > 0);

    expect(onExit).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.pidPath)).toBe(true);
    expect(fs.existsSync(paths.socketPath)).toBe(true);

    vi.advanceTimersByTime(LSP_DAEMON_STOP_RETRY_MS);
    await until(() => onExit.mock.calls.length === 1);

    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(onExit).toHaveBeenCalledTimes(1);
    errorLog.mockRestore();
  });

  it('keeps the automatic retry when an explicit close also fails', async () => {
    const paths = pathsIn('retry-after-explicit-close');
    const onExit = vi.fn();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const server = await serve(paths, [hoverTool()], onExit);
    const connection = await connect(paths);
    await until(() => server.leaseCount() === 1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    connection.close();
    await until(() => server.leaseCount() === 0);

    lockControl.failShutdown = 2;
    vi.advanceTimersByTime(LSP_DAEMON_IDLE_MS);
    await until(() => errorLog.mock.calls.length > 0);
    await expect(server.close()).rejects.toThrow('process_identity_lock_timeout');

    expect(onExit).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.pidPath)).toBe(true);

    vi.advanceTimersByTime(LSP_DAEMON_STOP_RETRY_MS);
    await until(() => onExit.mock.calls.length === 1);

    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(onExit).toHaveBeenCalledTimes(1);
    errorLog.mockRestore();
  });

  it('leaves a replacement daemon alone when a retry follows an onExit rejection', async () => {
    const paths = pathsIn('retry-after-exit-rejection');
    const first = await serve(paths, [hoverTool()], async () => {
      throw new Error('exit failed');
    });
    await expect(first.close()).rejects.toThrow('exit failed');

    const second = await serve(paths, [hoverTool()], vi.fn());
    await expect(first.close()).resolves.toBeUndefined();

    expect(fs.existsSync(paths.pidPath)).toBe(true);
    expect(fs.existsSync(paths.socketPath)).toBe(true);
    const connection = await connect(paths);
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    await second.close();
  });

  it('records an absolute staging path when the socket path is relative', async () => {
    const paths = pathsIn('relative-socket');
    const socketPath = path.relative(process.cwd(), path.join(paths.dir, 'ss'));
    cryptoControl.bytes = [0];

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()]);

    const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as {
      staging?: { path?: unknown };
    };
    expect(typeof record.staging?.path).toBe('string');
    expect(path.isAbsolute(record.staging?.path as string)).toBe(true);
    expect(record.staging?.path).toBe(path.join(paths.dir, '.0'));

    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('removes a retained staging entry when a retry completes cleanup', async () => {
    const paths = pathsIn('retry-staging-cleanup');
    cryptoControl.bytes = [0];
    const server = await serve(paths, [hoverTool()], vi.fn());
    const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as { staging?: { path?: string } };
    const stagingPath = record.staging?.path as string;
    expect(fs.lstatSync(stagingPath).ino).toBe(fs.lstatSync(paths.socketPath).ino);

    lockControl.failShutdown = 1;
    await expect(server.close()).rejects.toThrow('process_identity_lock_timeout');
    expect(fs.existsSync(paths.pidPath)).toBe(true);
    // The listener and its staging entry survive a lock failure, so a retry has to clean both up.
    expect(fs.existsSync(stagingPath)).toBe(true);

    await server.close();

    expect(fs.existsSync(stagingPath)).toBe(false);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(fs.existsSync(paths.pidPath)).toBe(false);
  });

  it('keeps staging recovery metadata when a teardown removal fails', async () => {
    const paths = pathsIn('teardown-removal-failure');
    cryptoControl.bytes = [0];
    const onExit = vi.fn();
    const server = await serve(paths, [hoverTool()], onExit);
    const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as {
      staging?: { path?: string };
    };
    const stagingPath = record.staging?.path as string;

    lockControl.failShutdown = 1;
    await expect(server.close()).rejects.toThrow('process_identity_lock_timeout');
    // The listener still owns its staging entry; fail the removal of the public link on the retry.
    fsControl.failRm.set(
      paths.socketPath,
      Object.assign(new Error('staging removal failed'), { code: 'EIO' }),
    );

    await expect(server.close()).rejects.toThrow('staging removal failed');
    expect(onExit).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.pidPath)).toBe(true);
    expect(fs.existsSync(paths.socketPath)).toBe(true);

    await server.close();

    expect(onExit).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(stagingPath)).toBe(false);
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(fs.existsSync(paths.pidPath)).toBe(false);
  });

  it('binds a relative socket path within its own pathname budget', async () => {
    const paths = pathsIn('relative-long-cwd');
    const previousCwd = process.cwd();
    let longDir = paths.dir;
    while (longDir.length < 130) {
      longDir = path.join(longDir, 'd'.repeat(40));
      fs.mkdirSync(longDir);
    }
    cryptoControl.bytes = [0];
    process.chdir(longDir);
    try {
      const server = await serve(
        { dir: longDir, socketPath: 'ss', pidPath: path.join(longDir, 'd.pid') },
        [hoverTool()],
      );
      const record = JSON.parse(fs.readFileSync(path.join(longDir, 'd.pid'), 'utf8')) as {
        staging?: { path?: string };
      };
      expect(path.isAbsolute(record.staging?.path as string)).toBe(true);
      expect(fs.existsSync(path.join(longDir, 'ss'))).toBe(true);

      const connection = await connect({
        dir: longDir,
        socketPath: 'ss',
        pidPath: path.join(longDir, 'd.pid'),
      });
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });

      await server.close();

      expect(fs.existsSync(path.join(longDir, 'ss'))).toBe(false);
      expect(fs.existsSync(path.join(longDir, 'd.pid'))).toBe(false);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('keeps the staging record when startup rollback cleanup fails', async () => {
    const paths = pathsIn('rollback-cleanup-failure');
    const socketPath = path.join(paths.dir, 'ss');
    fs.mkdirSync(paths.dir, { recursive: true });
    const stagingPath = path.join(paths.dir, '.0');
    cryptoControl.bytes = [0];
    fsControl.failLink.set(
      socketPath,
      Object.assign(new Error('publication denied'), { code: 'EACCES' }),
    );
    fsControl.failLstat.set(path.resolve(stagingPath), {
      error: Object.assign(new Error('staging lookup failed'), { code: 'EIO' }),
      // The staging name is checked, then identified after binding, so only the rollback lookup fails.
      occurrence: 3,
      seen: 0,
    });

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('publication denied');

    const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as {
      pid?: unknown;
      staging?: { path?: string; dev?: number; ino?: number };
    };
    expect(record.pid).toBe(process.pid);
    expect(record.staging?.path).toBe(path.resolve(stagingPath));
    expect(typeof record.staging?.dev).toBe('number');
    expect(typeof record.staging?.ino).toBe('number');

    // The retained failed claim must not block the next start from reclaiming the entry it recorded.
    fsControl.failLstat.clear();
    fsControl.failLink.clear();
    cryptoControl.bytes = [0];
    await serve(paths, [hoverTool()]);
    const retried = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as {
      pid?: unknown;
      failed?: unknown;
    };
    expect(retried.pid).toBe(process.pid);
    expect(retried.failed).toBeUndefined();
    const entries = fs.readdirSync(paths.dir).sort();
    expect(entries.filter((name) => !name.startsWith('.'))).toEqual([
      path.basename(paths.pidPath),
      'd.sock',
    ]);
    expect(entries.filter((name) => name.startsWith('.'))).toHaveLength(1);
  });

  it('retains a staging record whose probe cannot run', async () => {
    const paths = pathsIn('probe-unreachable');
    const previousCwd = process.cwd();
    let longDir = paths.dir;
    while (longDir.length < 130) {
      longDir = path.join(longDir, 'd'.repeat(40));
      fs.mkdirSync(longDir);
    }
    const stalePath = path.join(longDir, '.0');
    process.chdir(longDir);
    try {
      const staleServer = net.createServer();
      await new Promise<void>((resolve, reject) => {
        staleServer.once('error', reject);
        staleServer.listen('./.s', resolve);
      });
      fs.renameSync('.s', '.0');
      await new Promise<void>((resolve) => staleServer.close(() => resolve()));
      fs.writeFileSync(
        paths.pidPath,
        JSON.stringify({ pid: 2_000_000_000, startTime: 1, protocol: 1, staging: { path: stalePath } }),
        { mode: 0o600 },
      );
      cryptoControl.bytes = [0];

      const server = await serve({ dir: paths.dir, socketPath: 'ss', pidPath: paths.pidPath }, [hoverTool()]);

      const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as {
        retained?: Array<{ path?: string }>;
      };
      expect(record.retained).toEqual([{ path: stalePath }]);
      expect(fs.existsSync(stalePath)).toBe(true);

      await server.close();
      expect(fs.existsSync(stalePath)).toBe(true);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it.each([
    ['.0', 0x00],
    ['.1', 0x10],
    ['.f', 0xf0],
  ])('binds the bare relative staging name %s as a socket path', async (name, byte) => {
    const paths = pathsIn(`relative-staging-${name.slice(1)}`);
    const previousCwd = process.cwd();
    cryptoControl.bytes = [byte];
    process.chdir(paths.dir);
    try {
      const server = await serve({ dir: paths.dir, socketPath: 'ss', pidPath: paths.pidPath }, [hoverTool()]);
      const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as { staging?: { path?: string } };
      expect(record.staging?.path).toBe(path.join(paths.dir, name));
      const connection = await connect({ dir: paths.dir, socketPath: 'ss', pidPath: paths.pidPath });
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
      await server.close();
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('refuses to replace a regular file at the socket path', async () => {
    const paths = pathsIn('non-socket-endpoint');
    fs.mkdirSync(paths.dir, { recursive: true });
    const endpoint = path.join(paths.dir, 'ss');
    fs.writeFileSync(endpoint, 'keep me');

    await expect(
      startLspDaemonServer({ socketPath: endpoint, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('refusing to replace a non-socket entry');

    expect(fs.readFileSync(endpoint, 'utf8')).toBe('keep me');
    expect(fs.existsSync(paths.pidPath)).toBe(false);
  });

  it('keeps a directory-qualified relative staging bind within the pathname limit', async () => {
    const paths = pathsIn('relative-limit');
    const previousCwd = process.cwd();
    // Darwin reserves one more byte for the terminating NUL than Linux does for a Unix socket pathname.
    const socketPathBudget = process.platform === 'darwin' ? 103 : 107;
    const relativeDirectory = 'd'.repeat(socketPathBudget - 3);
    const relativeSocketPath = path.join(relativeDirectory, 'ss');
    expect(relativeSocketPath).toHaveLength(socketPathBudget);
    cryptoControl.bytes = [0];
    process.chdir(paths.dir);
    try {
      fs.mkdirSync(relativeDirectory, { recursive: true });
      const server = await serve(
        { dir: paths.dir, socketPath: relativeSocketPath, pidPath: paths.pidPath },
        [hoverTool()],
      );
      const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as {
        staging?: { path?: string };
      };
      expect(path.isAbsolute(record.staging?.path as string)).toBe(true);
      expect(fs.existsSync(relativeSocketPath)).toBe(true);

      const connection = await connect({
        dir: paths.dir,
        socketPath: relativeSocketPath,
        pidPath: paths.pidPath,
      });
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: { cwd: '/work', groupedOutput: false } })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });

      await server.close();
      expect(fs.existsSync(relativeSocketPath)).toBe(false);
    } finally {
      process.chdir(previousCwd);
    }
  });
});
