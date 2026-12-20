import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { startLspDaemonServer } from '../server.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const cryptoControl = vi.hoisted(() => ({ bytes: [] as number[] }));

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

const harness = createDaemonTestHarness();
const { pathsIn, hoverTool, serve, connect } = harness;

beforeEach(() => {
  cryptoControl.bytes = [];
  harness.setup();
});

afterEach(async () => {
  cryptoControl.bytes = [];
  await harness.cleanup();
});

describe('LSP daemon staging socket paths', () => {
  it('starts with a single-character Unix socket basename', async () => {
    const paths = pathsIn('short-socket');
    const socketPath = path.join(paths.dir, 'b');
    fs.mkdirSync(paths.dir, { recursive: true });
    cryptoControl.bytes = [0];

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });

    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(fs.existsSync(path.join(paths.dir, 'a'))).toBe(false);
  });

  it('retries staging-name collisions and leaves unrelated entries intact', async () => {
    const paths = pathsIn('staging-collision');
    const socketPath = path.join(paths.dir, 'dd');
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(path.join(paths.dir, '.0'), 'keep-zero');
    fs.writeFileSync(path.join(paths.dir, '.1'), 'keep-one');
    cryptoControl.bytes = [0, 1, 2];

    await serve({ dir: paths.dir, socketPath, pidPath: paths.pidPath }, [hoverTool()], undefined);
    const connection = await connect({ dir: paths.dir, socketPath, pidPath: paths.pidPath });

    await expect(connection.call('lsp_hover', { file: 'a.ts' }, { cwd: '/work' })).resolves.toEqual({
      content: [{ type: 'text', text: `hover ${path.resolve('/work', 'a.ts')}` }],
    });
    expect(fs.readFileSync(path.join(paths.dir, '.0'), 'utf8')).toBe('keep-zero');
    expect(fs.readFileSync(path.join(paths.dir, '.1'), 'utf8')).toBe('keep-one');
    expect(fs.existsSync(path.join(paths.dir, '.2'))).toBe(false);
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
    expect(fs.readdirSync(paths.dir).sort()).toEqual([winnerPid, path.basename(socketPath)].sort());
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
