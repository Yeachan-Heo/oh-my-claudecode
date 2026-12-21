import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { startLspDaemonServer } from '../server.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const cryptoControl = vi.hoisted(() => ({ bytes: [] as number[] }));
const fsControl = vi.hoisted(() => ({
  failRm: new Map<string, Error>(),
  failTempWrite: undefined as { path: string; occurrence: number; seen: number } | undefined,
  failTempRename: undefined as
    | { from: string; to: string; occurrence: number; seen: number }
    | undefined,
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
    rmSync: ((...args: Parameters<typeof actual.rmSync>) => {
      const entryPath = String(args[0]);
      const failure = fsControl.failRm.get(entryPath);
      if (failure) {
        fsControl.failRm.delete(entryPath);
        throw failure;
      }
      return actual.rmSync(...args);
    }) as typeof actual.rmSync,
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
const { pathsIn, hoverTool, serve, connect } = harness;

async function createStaleSocket(entryPath: string): Promise<{ dev: number; ino: number }> {
  const tempPath = path.join(path.dirname(entryPath), `.stale-tmp-${process.pid}`);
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
  fsControl.failTempWrite = undefined;
  fsControl.failTempRename = undefined;
  harness.setup();
});

afterEach(async () => {
  cryptoControl.bytes = [];
  fsControl.failRm.clear();
  fsControl.failTempWrite = undefined;
  fsControl.failTempRename = undefined;
  await harness.cleanup();
});

describe('LSP daemon stale staging recovery failures', () => {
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
    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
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
      await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
        content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
      });
    },
  );
});
