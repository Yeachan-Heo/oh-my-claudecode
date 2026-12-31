import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MEMORY_REFRESH_FLAG,
  requestMemoryRefresh,
  runMemoryRefresh,
  type MemoryRefreshBridge,
} from '../../scripts/lib/memory-refresh.mjs';

const SCRIPT = '/repo/scripts/session-start.mjs';
const ON = { OMC_MEMORY: '1' };

describe('memory refresh', () => {
  let dir: string;
  let lockPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-memory-refresh-'));
    lockPath = join(dir, 'state', 'index', 'memory-refresh.lock');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function fakeChild(pid = 4321) {
    return { pid, on: vi.fn(), unref: vi.fn() };
  }

  function writeLock(content: string) {
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, content);
  }

  it('starts nothing and writes no lock while OMC_MEMORY_INDEX is off', () => {
    const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) => fakeChild());

    expect(requestMemoryRefresh('/repo', {}, { lockPath, script: SCRIPT, spawn })).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('starts one detached child with no console window and returns without waiting for it', () => {
    const child = fakeChild();
    const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) => child);

    expect(requestMemoryRefresh('/repo', ON, { lockPath, script: SCRIPT, spawn })).toBe(true);

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(command).toBe(process.execPath);
    expect(args).toEqual([SCRIPT, MEMORY_REFRESH_FLAG, '/repo', lockPath]);
    expect(options).toMatchObject({
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { OMC_MEMORY: '1', OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(readFileSync(lockPath, 'utf8')).toBe('4321');
  });

  it('builds once for two requests: the second one finds the live lock of the first', () => {
    const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) => fakeChild(process.pid));

    expect(requestMemoryRefresh('/repo', ON, { lockPath, script: SCRIPT, spawn })).toBe(true);
    expect(requestMemoryRefresh('/repo', ON, { lockPath, script: SCRIPT, spawn })).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('replaces the lock of a process that has ended', () => {
    const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid;
    writeLock(String(dead));
    const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) => fakeChild());

    expect(requestMemoryRefresh('/repo', ON, { lockPath, script: SCRIPT, spawn })).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('keeps the lock of a process that still runs', () => {
    writeLock(String(process.pid));
    const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) => fakeChild());

    expect(requestMemoryRefresh('/repo', ON, { lockPath, script: SCRIPT, spawn })).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('releases the lock when the child fails to start, so the next request may try again', () => {
    const child = fakeChild();
    const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) => child);
    expect(requestMemoryRefresh('/repo', ON, { lockPath, script: SCRIPT, spawn })).toBe(true);

    const onError = child.on.mock.calls[0]?.[1] as () => void;
    expect(child.on.mock.calls[0]?.[0]).toBe('error');
    onError();

    expect(existsSync(lockPath)).toBe(false);
    expect(requestMemoryRefresh('/repo', ON, { lockPath, script: SCRIPT, spawn })).toBe(true);
  });

  it('leaves no lock and returns false when spawn throws', () => {
    const spawn = vi.fn((_command: string, _args: readonly string[], _options: object): never => {
      throw new Error('EMFILE');
    });

    expect(requestMemoryRefresh('/repo', ON, { lockPath, script: SCRIPT, spawn })).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('starts nothing from a background child', () => {
    const spawn = vi.fn((_command: string, _args: readonly string[], _options: object) => fakeChild());

    expect(requestMemoryRefresh('/repo', { ...ON, OMC_HOOK_BACKGROUND_CHILD: '1' }, { lockPath, script: SCRIPT, spawn })).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  describe('runMemoryRefresh', () => {
    it('rebuilds the index of the anchored root of the directory and releases the lock', async () => {
      writeLock('4321');
      const bridge: MemoryRefreshBridge = {
        refreshMemoryIndex: vi.fn(async (_root: string | null, _directory?: string) => {}),
        anchoredMemoryRoot: vi.fn((_cwd: string) => '/repo'),
      };

      await runMemoryRefresh({ directory: '/repo/sub', lockPath, bridge });

      expect(bridge.anchoredMemoryRoot).toHaveBeenCalledWith('/repo/sub');
      expect(bridge.refreshMemoryIndex).toHaveBeenCalledWith('/repo', '/repo/sub');
      expect(existsSync(lockPath)).toBe(false);
    });

    it('releases the lock and does nothing when the bridge is missing', async () => {
      writeLock('4321');

      await runMemoryRefresh({ directory: '/repo', lockPath, bridge: null });

      expect(existsSync(lockPath)).toBe(false);
    });

    it('releases the lock when the rebuild throws', async () => {
      writeLock('4321');
      const bridge: MemoryRefreshBridge = {
        refreshMemoryIndex: vi.fn(async (_root: string | null, _directory?: string): Promise<void> => {
          throw new Error('disk full');
        }),
        anchoredMemoryRoot: vi.fn((_cwd: string) => '/repo'),
      };

      await expect(runMemoryRefresh({ directory: '/repo', lockPath, bridge })).rejects.toThrow('disk full');
      expect(existsSync(lockPath)).toBe(false);
    });

    it('releases the lock and does nothing when the memory location is refused (null root)', async () => {
      writeLock('4321');
      const bridge: MemoryRefreshBridge = {
        refreshMemoryIndex: vi.fn(async (_root: string | null, _directory?: string) => {}),
        anchoredMemoryRoot: vi.fn((_cwd: string) => null),
      };

      await runMemoryRefresh({ directory: '/refused', lockPath, bridge });

      expect(bridge.anchoredMemoryRoot).toHaveBeenCalledWith('/refused');
      expect(bridge.refreshMemoryIndex).not.toHaveBeenCalled();
      expect(existsSync(lockPath)).toBe(false);
    });
  });
});
