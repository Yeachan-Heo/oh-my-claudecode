import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { startLspDaemonServer } from '../server.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const cryptoControl = vi.hoisted(() => ({ bytes: [] as number[] }));
const fsControl = vi.hoisted(() => ({
  hideLstat: new Set<string>(),
  failLstat: new Map<string, Error>(),
  onLink: undefined as ((stagingPath: string, targetPath: string) => void) | undefined,
  onLinkTarget: '',
  lastStagingPath: undefined as string | undefined,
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
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    linkSync: ((existingPath: Parameters<typeof actual.linkSync>[0], newPath: Parameters<typeof actual.linkSync>[1]) => {
      const target = String(newPath);
      if (fsControl.onLink && target === fsControl.onLinkTarget) {
        fsControl.lastStagingPath = String(existingPath);
        const hook = fsControl.onLink;
        fsControl.onLink = undefined;
        hook(String(existingPath), target);
      }
      return actual.linkSync(existingPath, newPath);
    }) as typeof actual.linkSync,
  };
});

const harness = createDaemonTestHarness();
const { pathsIn, hoverTool, serve, connect } = harness;

function lockArtifacts(socketPath: string): string[] {
  const directory = path.dirname(path.resolve(socketPath));
  let canonicalDirectory = directory;
  try {
    canonicalDirectory = fs.realpathSync(directory);
  } catch {
    // The directory may not exist in this test.
  }
  const digest = createHash('sha256').update(canonicalDirectory).digest('hex');
  const prefix = `.omc-lsp-start-${digest}`;
  try {
    return fs.readdirSync(canonicalDirectory).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
}

beforeEach(() => {
  cryptoControl.bytes = [];
  fsControl.hideLstat.clear();
  fsControl.failLstat.clear();
  fsControl.onLink = undefined;
  fsControl.onLinkTarget = '';
  fsControl.lastStagingPath = undefined;
  harness.setup();
});

afterEach(async () => {
  cryptoControl.bytes = [];
  fsControl.hideLstat.clear();
  fsControl.failLstat.clear();
  fsControl.onLink = undefined;
  fsControl.onLinkTarget = '';
  fsControl.lastStagingPath = undefined;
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

    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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

    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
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
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    for (const candidate of candidates.slice(1)) {
      expect(fs.readFileSync(path.join(paths.dir, candidate), 'utf8')).toBe(`keep-${candidate}`);
    }
  });
});
