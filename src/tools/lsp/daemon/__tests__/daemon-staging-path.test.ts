import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { createHash } from 'crypto';
import { withProcessIdentityFileLock } from '../../../../team/process-identity-lock.js';
import { LspDaemonConnection, LspDaemonUnavailableError } from '../client.js';
import { startLspDaemonServer } from '../server.js';
import { CALLER, createDaemonTestHarness } from './daemon-test-helpers.js';

const cryptoControl = vi.hoisted(() => ({ bytes: [] as number[] }));
const fsControl = vi.hoisted(() => ({
  hideLstat: new Set<string>(),
  failLstat: new Map<string, Error>(),
  failLstatAfter: new Map<string, { remaining: number; error: Error }>(),
  onLink: undefined as ((stagingPath: string, targetPath: string) => void) | undefined,
  onLinkTarget: '',
  onLinkSuccess: undefined as ((stagingPath: string, targetPath: string) => void) | undefined,
  onLinkSuccessTarget: '',
  lastStagingPath: undefined as string | undefined,
  failTempWrite: undefined as { path: string; occurrence: number; seen: number } | undefined,
  failTempRename: undefined as
    | { from: string; to: string; occurrence: number; seen: number }
    | undefined,
  failLink: new Map<string, Error>(),
}));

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
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      const entryPath = String(args[0]);
      const failure = fsControl.failLstat.get(entryPath);
      if (failure) throw failure;
      if (fsControl.hideLstat.has(entryPath)) {
        throw Object.assign(new Error('ENOENT: hidden for race test'), { code: 'ENOENT' });
      }
      const deferred = fsControl.failLstatAfter.get(entryPath);
      if (deferred) {
        if (deferred.remaining === 0) throw deferred.error;
        deferred.remaining -= 1;
      }
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    linkSync: ((existingPath: Parameters<typeof actual.linkSync>[0], newPath: Parameters<typeof actual.linkSync>[1]) => {
      const target = String(newPath);
      const linkFailure = fsControl.failLink.get(target);
      if (linkFailure) {
        fsControl.failLink.delete(target);
        throw linkFailure;
      }
      if (fsControl.onLink && target === fsControl.onLinkTarget) {
        fsControl.lastStagingPath = String(existingPath);
        const hook = fsControl.onLink;
        fsControl.onLink = undefined;
        hook(String(existingPath), target);
      }
      const result = actual.linkSync(existingPath, newPath);
      // Unlike onLink, this hook runs only after the link exists, so a test can observe that a contender owns the lock.
      if (fsControl.onLinkSuccess && target === fsControl.onLinkSuccessTarget) {
        const hook = fsControl.onLinkSuccess;
        fsControl.onLinkSuccess = undefined;
        hook(String(existingPath), target);
      }
      return result;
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

const harness = createDaemonTestHarness();
const { pathsIn, hoverTool, serve, connect, rawConnect } = harness;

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

function lockPathFor(socketPath: string): string {
  const canonicalDirectory = fs.realpathSync(path.dirname(path.resolve(socketPath)));
  const digest = createHash('sha256').update(canonicalDirectory).digest('hex');
  return path.join(canonicalDirectory, `.omc-lsp-start-${digest}`);
}

function lockArtifacts(socketPath: string): string[] {
  try {
    const lockPath = lockPathFor(socketPath);
    const prefix = path.basename(lockPath);
    return fs.readdirSync(path.dirname(lockPath)).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
}

beforeEach(() => {
  cryptoControl.bytes = [];
  fsControl.hideLstat.clear();
  fsControl.failLstat.clear();
  fsControl.failLstatAfter.clear();
  fsControl.onLink = undefined;
  fsControl.onLinkTarget = '';
  fsControl.onLinkSuccess = undefined;
  fsControl.onLinkSuccessTarget = '';
  fsControl.lastStagingPath = undefined;
  fsControl.failTempWrite = undefined;
  fsControl.failTempRename = undefined;
  fsControl.failLink.clear();
  harness.setup();
});

afterEach(async () => {
  cryptoControl.bytes = [];
  fsControl.hideLstat.clear();
  fsControl.failLstat.clear();
  fsControl.failLstatAfter.clear();
  fsControl.onLink = undefined;
  fsControl.onLinkTarget = '';
  fsControl.onLinkSuccess = undefined;
  fsControl.onLinkSuccessTarget = '';
  fsControl.lastStagingPath = undefined;
  fsControl.failTempWrite = undefined;
  fsControl.failTempRename = undefined;
  fsControl.failLink.clear();
  await harness.cleanup();
});

describe.skipIf(process.platform === 'win32')('LSP daemon staging socket paths', () => {
  it('starts with a single-character Unix socket basename and keeps its staging path reserved', async () => {
    const paths = pathsIn('short-socket');
    const socketPath = path.join(paths.dir, 'b');
    fs.mkdirSync(paths.dir, { recursive: true });
    cryptoControl.bytes = [0];

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });

    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(fs.existsSync(path.join(paths.dir, 'a'))).toBe(true);
  });

  it('retries staging-name collisions and leaves unrelated entries intact', async () => {
    const paths = pathsIn('staging-collision');
    const socketPath = path.join(paths.dir, 'dd');
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(path.join(paths.dir, '.0'), 'keep-zero');
    fs.writeFileSync(path.join(paths.dir, '.1'), 'keep-one');
    cryptoControl.bytes = [0x00, 0x11, 0x22];

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });

    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(fs.readFileSync(path.join(paths.dir, '.0'), 'utf8')).toBe('keep-zero');
    expect(fs.readFileSync(path.join(paths.dir, '.1'), 'utf8')).toBe('keep-one');
    expect(fs.existsSync(path.join(paths.dir, '.2'))).toBe(true);
  });

  it('treats a dangling symlink staging entry as a collision', async () => {
    const paths = pathsIn('staging-symlink');
    const socketPath = path.join(paths.dir, 'ff');
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.symlinkSync('missing-target', path.join(paths.dir, '.0'));
    cryptoControl.bytes = [0x00, 0x11];

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });

    expect(fs.lstatSync(path.join(paths.dir, '.0')).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(paths.dir, '.0'))).toBe('missing-target');
    expect(fs.existsSync(path.join(paths.dir, '.1'))).toBe(true);
  });

  it('preserves an unowned staging entry when binding loses a race and allows a later start', async () => {
    const paths = pathsIn('staging-bind-race');
    const socketPath = path.join(paths.dir, 'hh');
    const stagingPath = path.join(paths.dir, '.0');
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.symlinkSync('missing-target', stagingPath);
    fsControl.hideLstat.add(stagingPath);
    cryptoControl.bytes = [0];

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow();
    fsControl.hideLstat.clear();

    expect(fs.lstatSync(stagingPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(stagingPath)).toBe('missing-target');
    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.readdirSync(paths.dir)).toEqual(['.0']);
    expect(lockArtifacts(socketPath)).toEqual([]);

    cryptoControl.bytes = [0x11];
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(fs.lstatSync(stagingPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(stagingPath)).toBe('missing-target');
  });

  it('preserves an existing endpoint on publication failure, cleans artifacts, and allows retry', async () => {
    const paths = pathsIn('staging-link-failure');
    const socketPath = path.join(paths.dir, 'd.sock');
    fs.mkdirSync(paths.dir, { recursive: true });
    fsControl.onLinkTarget = socketPath;
    fsControl.onLink = (_stagingPath, targetPath) => {
      fs.writeFileSync(targetPath, 'existing endpoint');
      throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
    };

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('EEXIST');

    expect(fs.readFileSync(socketPath, 'utf8')).toBe('existing endpoint');
    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.readdirSync(paths.dir)).toEqual([path.basename(socketPath)]);
    expect(lockArtifacts(socketPath)).toEqual([]);
    expect(fsControl.lastStagingPath).toBeDefined();
    expect(fs.existsSync(fsControl.lastStagingPath as string)).toBe(false);

    fs.rmSync(socketPath);
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('rejects non-ENOENT staging lookup failures without deleting unrelated entries and allows retry', async () => {
    const paths = pathsIn('staging-lookup-failure');
    const socketPath = path.join(paths.dir, 'ii');
    const stagingPath = path.join(paths.dir, '.0');
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(path.join(paths.dir, 'keep-unrelated'), 'keep');
    cryptoControl.bytes = [0];
    fsControl.failLstat.set(stagingPath, Object.assign(new Error('permission denied'), { code: 'EACCES' }));

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('permission denied');

    expect(fs.readFileSync(path.join(paths.dir, 'keep-unrelated'), 'utf8')).toBe('keep');
    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.readdirSync(paths.dir)).toEqual(['keep-unrelated']);
    expect(lockArtifacts(socketPath)).toEqual([]);

    fsControl.failLstat.clear();
    cryptoControl.bytes = [0];
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('serializes concurrent starts whose public and staging pathnames overlap', async () => {
    const paths = pathsIn('staging-overlap');
    fs.mkdirSync(paths.dir, { recursive: true });
    const endpointA = path.join(paths.dir, 'a');
    const endpointB = path.join(paths.dir, 'b');
    const pidA = path.join(paths.dir, 'a.pid');
    const pidB = path.join(paths.dir, 'b.pid');
    cryptoControl.bytes = [0, 1];

    const results = await Promise.allSettled([
      startLspDaemonServer({ socketPath: endpointB, pidPath: pidB, tools: [hoverTool()] }),
      startLspDaemonServer({ socketPath: endpointA, pidPath: pidA, tools: [hoverTool()] }),
    ]);
    const started = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof startLspDaemonServer>>> =>
        result.status === 'fulfilled',
    );
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    for (const result of started) harness.servers.push(result.value);

    expect(started).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0].reason as Error).message).toContain('already answers');
    expect([fs.existsSync(pidA), fs.existsSync(pidB)].filter(Boolean)).toHaveLength(1);
    expect(fs.existsSync(endpointA)).toBe(true);
    expect(fs.existsSync(endpointB)).toBe(true);
    const connection = await connect({ dir: paths.dir, socketPath: endpointB, pidPath: pidA });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('cleans up when post-bind staging identity lookup fails and allows retry', async () => {
    const paths = pathsIn('staging-post-bind-failure');
    const socketPath = path.join(paths.dir, 'kk');
    const stagingPath = path.join(paths.dir, '.0');
    fs.mkdirSync(paths.dir, { recursive: true });
    cryptoControl.bytes = [0];
    fsControl.failLstatAfter.set(stagingPath, {
      remaining: 1,
      error: Object.assign(new Error('post-bind lookup failed'), { code: 'EIO' }),
    });

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('post-bind lookup failed');

    expect(fs.readdirSync(paths.dir)).toEqual([]);
    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(lockArtifacts(socketPath)).toEqual([]);

    fsControl.failLstatAfter.clear();
    cryptoControl.bytes = [0];
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it.each(['with identity', 'path-only'] as const)(
    'reclaims a dead daemon staging socket (%s) during crash recovery',
    async (mode) => {
      const paths = pathsIn(`staging-crash-${mode}`);
      const socketPath = path.join(paths.dir, 'mm');
      const stalePath = path.join(paths.dir, '.0');
      fs.mkdirSync(paths.dir, { recursive: true });
      const identity = await createStaleSocket(stalePath);
      const others = '123456789abcdef'.split('').map((hex) => `.${hex}`);
      for (const other of others) fs.writeFileSync(path.join(paths.dir, other), `keep-${other}`);
      const staging = mode === 'with identity' ? { path: stalePath, ...identity } : { path: stalePath };
      fs.writeFileSync(
        paths.pidPath,
        JSON.stringify({ pid: 2_000_000_000, startTime: 1, protocol: 1, staging }),
        { mode: 0o600 },
      );
      cryptoControl.bytes = Array.from({ length: 8 }, () => 0);

      await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
      const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
      for (const other of others) {
        expect(fs.readFileSync(path.join(paths.dir, other), 'utf8')).toBe(`keep-${other}`);
      }
      const record = JSON.parse(fs.readFileSync(paths.pidPath, 'utf8')) as {
        pid: number;
        staging?: { path: string; dev?: number; ino?: number };
      };
      const newIdentity = fs.lstatSync(stalePath);
      expect(record.pid).toBe(process.pid);
      expect(record.staging).toEqual({ path: stalePath, dev: newIdentity.dev, ino: newIdentity.ino });
    },
  );

  it('reclaims a stale staging record whose socket entry is already gone', async () => {
    const paths = pathsIn('staging-crash-missing');
    const socketPath = path.join(paths.dir, 'mm');
    const missingPath = path.join(paths.dir, '.0');
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(
      paths.pidPath,
      JSON.stringify({
        pid: 2_000_000_000,
        startTime: 1,
        protocol: 1,
        staging: { path: missingPath, dev: 1, ino: 1 },
      }),
      { mode: 0o600 },
    );
    cryptoControl.bytes = Array.from({ length: 8 }, () => 0);

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('preserves stale staging entries whose identity does not match or which are not sockets', async () => {
    const paths = pathsIn('staging-crash-preserve');
    const socketPath = path.join(paths.dir, 'nn');
    const stalePath = path.join(paths.dir, '.0');
    fs.mkdirSync(paths.dir, { recursive: true });
    const identity = await createStaleSocket(stalePath);
    fs.writeFileSync(
      paths.pidPath,
      JSON.stringify({
        pid: 2_000_000_000,
        startTime: 1,
        protocol: 1,
        staging: { path: stalePath, dev: identity.dev, ino: identity.ino + 1 },
      }),
      { mode: 0o600 },
    );
    cryptoControl.bytes = [0x11];
    const first = await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const firstConnection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(firstConnection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(fs.lstatSync(stalePath).ino).toBe(identity.ino);
    await first.close();

    fs.rmSync(stalePath, { force: true });
    fs.writeFileSync(stalePath, 'non-socket replacement');
    const stat = fs.lstatSync(stalePath);
    fs.writeFileSync(
      paths.pidPath,
      JSON.stringify({
        pid: 2_000_000_000,
        startTime: 1,
        protocol: 1,
        staging: { path: stalePath, dev: stat.dev, ino: stat.ino },
      }),
      { mode: 0o600 },
    );
    cryptoControl.bytes = [0x11];
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const secondConnection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(secondConnection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(fs.readFileSync(stalePath, 'utf8')).toBe('non-socket replacement');
  });

  it('preserves a path-only stale staging entry whose socket still answers', async () => {
    const paths = pathsIn('staging-crash-live');
    const socketPath = path.join(paths.dir, 'oo');
    const livePath = path.join(paths.dir, '.0');
    fs.mkdirSync(paths.dir, { recursive: true });
    const liveServer = net.createServer();
    await new Promise<void>((resolve) => liveServer.listen(livePath, resolve));
    try {
      fs.writeFileSync(
        paths.pidPath,
        JSON.stringify({ pid: 2_000_000_000, startTime: 1, protocol: 1, staging: { path: livePath } }),
        { mode: 0o600 },
      );
      cryptoControl.bytes = [0x11];
      await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
      const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
      expect(fs.existsSync(livePath)).toBe(true);
      const probe = await rawConnect(livePath);
      probe.socket.destroy();
    } finally {
      await new Promise<void>((resolve) => liveServer.close(() => resolve()));
    }
  });

  it('does not place startup locks under TMPDIR', async () => {
    const paths = pathsIn('tmpdir-independent');
    const envTmp = path.join(paths.dir, 'environment-tmp');
    fs.mkdirSync(envTmp, { recursive: true });
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = envTmp;
    try {
      await serve({ dir: paths.dir, socketPath: path.join(paths.dir, 'jj'), pidPath: paths.pidPath }, [hoverTool()], undefined);
      const connection = await connect({
        dir: paths.dir,
        socketPath: path.join(paths.dir, 'jj'),
        pidPath: paths.pidPath,
      });
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
      expect(fs.readdirSync(envTmp)).toEqual([]);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
  });

  it('keeps a staging pathname reserved until its listener closes', async () => {
    const paths = pathsIn('staging-reserved');
    fs.mkdirSync(paths.dir, { recursive: true });
    const endpointA = path.join(paths.dir, 'a');
    const endpointB = path.join(paths.dir, 'b');
    const pidA = path.join(paths.dir, 'a.pid');
    const pidB = path.join(paths.dir, 'b.pid');
    cryptoControl.bytes = [0];

    const first = await serve({ dir: paths.dir, socketPath: endpointB, pidPath: pidB }, [hoverTool()], undefined);
    expect(fs.existsSync(endpointA)).toBe(true);
    expect(fs.existsSync(endpointB)).toBe(true);

    await expect(
      startLspDaemonServer({ socketPath: endpointA, pidPath: pidA, tools: [hoverTool()] }),
    ).rejects.toThrow('already answers');
    expect(fs.existsSync(endpointA)).toBe(true);
    expect(fs.existsSync(pidA)).toBe(false);

    await first.close();
    expect(fs.existsSync(endpointA)).toBe(false);
    expect(fs.existsSync(endpointB)).toBe(false);

    cryptoControl.bytes = [1];
    await serve({ dir: paths.dir, socketPath: endpointA, pidPath: pidA }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath: endpointA, pidPath: pidA });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('destroys a client accepted while teardown waits for the directory lock', async () => {
    const paths = pathsIn('shutdown-late-attach');
    fs.mkdirSync(paths.dir, { recursive: true });
    const socketPath = path.join(paths.dir, 'd.sock');
    const server = await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()]);
    const lockPath = lockPathFor(socketPath);
    let markAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const holding = withProcessIdentityFileLock(lockPath, async () => {
      markAcquired();
      await hold;
    });
    await acquired;
    try {
      const closing = server.close();
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      await expect(LspDaemonConnection.attach(socketPath)).rejects.toBeInstanceOf(LspDaemonUnavailableError);
      releaseHold();
      await holding;
      await closing;
    } finally {
      releaseHold();
      await holding.catch(() => undefined);
    }
  });

  it('serializes shutdown cleanup with a concurrent replacement start', async () => {
    const paths = pathsIn('shutdown-replacement-race');
    fs.mkdirSync(paths.dir, { recursive: true });
    const socketPath = path.join(paths.dir, 'd.sock');
    const pidA = path.join(paths.dir, 'a.pid');
    const pidB = path.join(paths.dir, 'b.pid');
    const first = await serve({ dir: paths.dir, socketPath, pidPath: pidA }, [hoverTool()], undefined);
    const lockPath = lockPathFor(socketPath);
    let markAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      markAcquired = resolve;
    });
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const holding = withProcessIdentityFileLock(lockPath, async () => {
      markAcquired();
      await hold;
    });
    await acquired;
    let markCleanupLocked!: () => void;
    const cleanupLocked = new Promise<void>((resolve) => {
      markCleanupLocked = resolve;
    });
    // Signal when shutdown cleanup holds the startup lock. The replacement then starts while cleanup is inside its critical
    // section, so the two no longer race for the lock that the hold releases and the outcome is deterministic.
    fsControl.onLinkSuccessTarget = lockPath;
    fsControl.onLinkSuccess = () => markCleanupLocked();
    try {
      const closing = first.close();
      releaseHold();
      await holding;
      await cleanupLocked;
      const starting = startLspDaemonServer({ socketPath, pidPath: pidB, tools: [hoverTool()] });
      const [second] = await Promise.all([starting, closing]);
      harness.servers.push(second);

      expect(fs.existsSync(socketPath)).toBe(true);
      expect(fs.existsSync(pidA)).toBe(false);
      const connection = await connect({ dir: paths.dir, socketPath, pidPath: pidB });
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
    } finally {
      fsControl.onLinkSuccess = undefined;
      fsControl.onLinkSuccessTarget = '';
      releaseHold();
      await holding.catch(() => undefined);
    }
  });

  it.each([
    ['write', 1],
    ['rename', 1],
    ['write', 2],
    ['rename', 2],
  ] as const)('cleans up a pid record update %s failure at step %s and allows retry', async (operation, occurrence) => {
    const paths = pathsIn(`pid-update-${operation}-${occurrence}`);
    const socketPath = path.join(paths.dir, 'qq');
    const tempPath = `${paths.pidPath}.${process.pid}.tmp`;
    fs.mkdirSync(paths.dir, { recursive: true });
    cryptoControl.bytes = [0];
    if (operation === 'write') {
      fsControl.failTempWrite = { path: tempPath, occurrence, seen: 0 };
    } else {
      fsControl.failTempRename = {
        from: tempPath,
        to: paths.pidPath,
        occurrence,
        seen: 0,
      };
    }

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('pid record update failed');

    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.existsSync(tempPath)).toBe(false);
    expect(fs.readdirSync(paths.dir)).toEqual([]);
    expect(lockArtifacts(socketPath)).toEqual([]);

    fsControl.failTempWrite = undefined;
    fsControl.failTempRename = undefined;
    cryptoControl.bytes = [0];
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('preserves stale staging metadata when startup lock acquisition fails', async () => {
    const paths = pathsIn('stale-metadata-lock-failure');
    const socketPath = path.join(paths.dir, 'rr');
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
    fsControl.failLink.set(
      lockPathFor(socketPath),
      Object.assign(new Error('lock acquisition denied'), { code: 'EACCES' }),
    );
    cryptoControl.bytes = [0];

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('lock acquisition denied');

    expect(JSON.parse(fs.readFileSync(paths.pidPath, 'utf8'))).toEqual(staleRecord);
    expect(fs.lstatSync(stalePath).ino).toBe(identity.ino);
    expect(lockArtifacts(socketPath)).toEqual([]);

    cryptoControl.bytes = [0];
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('allows only one concurrent start to publish the same socket path', async () => {
    const paths = pathsIn('staging-concurrent-publish');
    const socketPath = path.join(paths.dir, 'd.sock');
    const pidA = path.join(paths.dir, 'a.pid');
    const pidB = path.join(paths.dir, 'b.pid');
    const optionsA = { socketPath, pidPath: pidA, tools: [hoverTool()] };
    const optionsB = { socketPath, pidPath: pidB, tools: [hoverTool()] };

    const results = await Promise.allSettled([startLspDaemonServer(optionsA), startLspDaemonServer(optionsB)]);
    const started = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof startLspDaemonServer>>> =>
        result.status === 'fulfilled',
    );
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    for (const result of started) harness.servers.push(result.value);

    expect(started).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect([fs.existsSync(pidA), fs.existsSync(pidB)].filter(Boolean)).toHaveLength(1);
    const winnerPid = fs.existsSync(pidA) ? path.basename(pidA) : path.basename(pidB);
    const entries = fs.readdirSync(paths.dir);
    expect(entries).toContain(winnerPid);
    expect(entries).toContain(path.basename(socketPath));
    expect(entries.filter((name) => name.startsWith('.'))).toHaveLength(1);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: pidA });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
  });

  it('cleans up after exhausting staging-name attempts and allows a later start', async () => {
    const paths = pathsIn('staging-exhausted');
    const socketPath = path.join(paths.dir, 'ee');
    fs.mkdirSync(paths.dir, { recursive: true });
    const candidates = '0123456789abcdef'.split('').map((hex) => `.${hex}`);
    for (const candidate of candidates) {
      fs.writeFileSync(path.join(paths.dir, candidate), `keep-${candidate}`);
    }
    cryptoControl.bytes = Array.from({ length: 8 }, () => 0);

    await expect(
      startLspDaemonServer({ socketPath, pidPath: paths.pidPath, tools: [hoverTool()] }),
    ).rejects.toThrow('cannot choose a staging socket path');
    for (const candidate of candidates) {
      expect(fs.readFileSync(path.join(paths.dir, candidate), 'utf8')).toBe(`keep-${candidate}`);
    }
    expect(fs.existsSync(paths.pidPath)).toBe(false);
    expect(fs.readdirSync(paths.dir).sort()).toEqual(candidates.sort());

    fs.rmSync(path.join(paths.dir, '.0'));
    cryptoControl.bytes = [0];
    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { context: CALLER })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    for (const candidate of candidates.slice(1)) {
      expect(fs.readFileSync(path.join(paths.dir, candidate), 'utf8')).toBe(`keep-${candidate}`);
    }
  });
});
