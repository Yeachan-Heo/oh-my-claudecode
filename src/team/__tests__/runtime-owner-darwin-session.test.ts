// A Git hook that called setpgid(0, 0) leaves the owner's process group but stays in its session. On Linux the macOS code runs with `ps` of
// Linux and a stand-in for the native addon; the macOS job in CI runs it with the real ones.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { inspectServiceOwnerGroup, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { strictProcessStartIdentityForPlatform } from '../team-owner-epoch.js';

const native = vi.hoisted(() => ({ isMac: process.platform === 'darwin', hasSession: true }));
vi.mock('../../graph/runtime/native-contained-fs.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../graph/runtime/native-contained-fs.js')>();
  const session = (pid: number): number | null => {
    if (native.isMac) return original.getNativeContainedFs().processSession(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[3]);
    } catch {
      return null;
    }
  };
  return {
    ...original,
    getNativeContainedFs: () => ({
      // The functions of the addon are not enumerable, so a spread would leave them out.
      processStartTime: (pid: number) => (
        native.isMac ? original.getNativeContainedFs().processStartTime(pid) : { seconds: 1_700_000_000, microseconds: 123_456 }
      ),
      processSession: native.hasSession ? session : undefined,
    }),
  };
});

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('a macOS owner whose hook left its process group', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let owner: ChildProcess | undefined;
  let hookPid = 0;

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    native.hasSession = true;
    for (const pid of [owner?.pid, hookPid]) if (pid && isAlive(pid)) process.kill(pid, 'SIGKILL');
    owner = undefined;
    hookPid = 0;
  });

  /** Starts an owner with such a hook, and ends the owner if asked. */
  async function start(endOwner: boolean): Promise<{ pid: number; startedAt: string }> {
    owner = spawn(process.execPath, ['-e', `
      const hook = require('node:child_process').spawn('python3', ['-c',
        'import os, time; os.setpgid(0, 0); print(os.getpid(), flush=True); time.sleep(60)'], { stdio: ['ignore', 'pipe', 'ignore'] });
      hook.stdout.once('data', (data) => process.stdout.write(data));
      setInterval(() => {}, 1000);
    `], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const pid = owner.pid!;
    hookPid = Number(String((await once(owner.stdout!, 'data'))[0]).trim());
    expect(hookPid).toBeGreaterThan(1);
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    const startedAt = strictProcessStartIdentityForPlatform(pid, 'darwin')!;
    expect(startedAt).toMatch(/^darwin:/);
    if (endOwner) {
      const exited = once(owner, 'exit');
      owner.kill('SIGKILL');
      await exited;
    }
    return { pid, startedAt };
  }

  it('finds the hook after the owner ended', async () => {
    const { pid, startedAt } = await start(true);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt)).toEqual({ status: 'ours-running', pids: [hookPid], leaderAlive: false });
  });

  it.each([['a running owner', false], ['an owner that ended', true]])('ends the hook of %s before it reports the owner as stopped', async (_name, ended) => {
    const { pid, startedAt } = await start(ended);
    await expect(terminateServiceOwnerProcessGroup(pid, startedAt, startedAt, 10_000)).resolves.toBe('terminated');
    expect(isAlive(hookPid)).toBe(false);
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt)).toEqual({ status: 'stopped' });
  });

  it('reports an owner as stopped once its hook has ended too', async () => {
    const { pid, startedAt } = await start(true);
    process.kill(hookPid, 'SIGKILL');
    await vi.waitFor(() => expect(isAlive(hookPid)).toBe(false), { timeout: 5_000 });
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt)).toEqual({ status: 'stopped' });
  });

  it('cannot tell without the session call of the native addon', async () => {
    const { pid, startedAt } = await start(true);
    native.hasSession = false;
    expect(inspectServiceOwnerGroup(pid, startedAt, startedAt)).toEqual({ status: 'unknown' });
  });
});
