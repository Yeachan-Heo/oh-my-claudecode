// The macOS code that finds what a hook started, run on Linux with its `ps` and a stand-in for the native addon.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { darwinHookDescendants, endVerifiedDarwinHooks } from '../runtime-owner-darwin-fenced-hooks.js';
import { terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { readLinuxProcStat, RESIDENT_RUNTIME_INSTANCE_ENV_KEY } from '../scale-up-descendants.js';
import { endOwnerOfGroupLeaver } from './helpers/group-leaver.js';

/** As macOS gives the start of a process, made of the ticks of Linux. */
function startOf(ticks: number): { seconds: number; microseconds: number } {
  return { seconds: 1_700_000_000 + Math.floor(ticks / 1000), microseconds: (ticks % 1000) * 1000 + 1 };
}
const identityOf = (ticks: number): string => `darwin:${startOf(ticks).seconds}:${startOf(ticks).microseconds}`;

const native = vi.hoisted(() => ({ hiddenStarts: new Map<number, number>(), reused: new Set<number>(), environment: [] as string[] }));
vi.mock('../../graph/runtime/native-contained-fs.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../graph/runtime/native-contained-fs.js')>(),
  getNativeContainedFs: () => ({
    processStartTime: (pid: number) => {
      const hidden = native.hiddenStarts.get(pid) ?? 0;
      if (hidden > 0) native.hiddenStarts.set(pid, hidden - 1);
      const stat = hidden > 0 ? null : readLinuxProcStat(pid);
      return stat && startOf(stat.startTicks + (native.reused.has(pid) ? 1 : 0));
    },
    processSession: (pid: number) => readLinuxProcStat(pid)?.session ?? null,
    processEnvironment: () => native.environment,
    processCwd: () => '/',
  }),
}));

describe.skipIf(process.platform !== 'linux')('what a hook of a macOS owner started, once a process with its PID has ended', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let pids: number[] = [];
  let leader = 0;
  let child = 0;
  const childrenOf = (pid: number): number[] => execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).split('\n')
    .map((row) => row.trim().split(/\s+/).map(Number)).filter(([, ppid]) => ppid === pid).map(([found]) => found!);

  beforeEach(async () => {
    // The parent of the session leader never reads its exit, so it stays a zombie.
    const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); setInterval(() => {}, 1000);";
    const parent = spawn('sh', ['-c', 'setsid "$0" -e "$1" & exec sleep 60', process.execPath, script], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdio: 'ignore' });
    pids.push(parent.pid!);
    await expect.poll(() => childrenOf(parent.pid!).filter((pid) => readLinuxProcStat(pid)?.session === pid), { timeout: 10_000 }).toHaveLength(1);
    leader = childrenOf(parent.pid!)[0]!;
    pids.push(leader);
    await expect.poll(() => childrenOf(leader), { timeout: 10_000 }).toHaveLength(1);
    child = childrenOf(leader)[0]!;
    pids.push(child);
    process.kill(leader, 'SIGKILL');
    await expect.poll(() => readLinuxProcStat(leader)?.state).toBe('Z');
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  }, 30_000);

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    native.hiddenStarts.clear();
    native.environment = [];
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It has ended.
      }
    }
    pids = [];
  });

  /** The hook with the start time of the process, or with one that is so many ticks earlier. */
  const withStart = (earlier = 0) => ({
    pid: leader, session: leader, startTicks: 0, hookMarker: `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=descendants`, startedByGit: true,
    startIdentity: identityOf(readLinuxProcStat(leader)!.startTicks - earlier),
  });

  it('finds the child of the hook and ends it', () => {
    const found = darwinHookDescendants([withStart()]);
    expect(found.map(({ pid }) => pid)).toEqual([child]);
    expect(endVerifiedDarwinHooks(found)).toBe('killed');
  });

  it('leaves the child of another process that got the PID', () => {
    expect(darwinHookDescendants([withStart(1)])).toEqual([]);
  });

  it('takes a process in the session only by its marker once nothing has the PID of the hook', async () => {
    const hook = withStart();
    process.kill(pids[0]!, 'SIGKILL');
    await expect.poll(() => readLinuxProcStat(leader), { timeout: 10_000 }).toBeNull();
    expect(() => darwinHookDescendants([hook])).toThrow('Nothing shows whether a hook started process');
    native.environment = [hook.hookMarker];
    expect(darwinHookDescendants([hook]).map(({ pid }) => pid)).toEqual([child]);
  }, 20_000);

  it('looks again when the start time is gone right after the list was read', () => {
    native.hiddenStarts.set(leader, 1);
    expect(darwinHookDescendants([withStart(1)])).toEqual([]);
    native.hiddenStarts.set(leader, 1);
    expect(darwinHookDescendants([withStart()]).map(({ pid }) => pid)).toEqual([child]);
  });

  it('cannot tell while the start time stays hidden', () => {
    native.hiddenStarts.set(leader, 1_000);
    expect(() => darwinHookDescendants([withStart()])).toThrow('The processes cannot be read');
  });
});

describe.skipIf(process.platform !== 'linux')('a macOS owner whose hook only left its group', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => {
    vi.restoreAllMocks();
    native.reused.clear();
    Object.defineProperty(process, 'platform', platform);
  });

  it.each(['hook', 'group'] as const)('signals no group of another process that got the PID of the owner once the %s was stopped', async (stopped) => {
    const root = mkdtempSync(join(tmpdir(), 'omc-darwin-reused-'));
    // With job control, the shell gives the process in the background a group of its own.
    const owner = spawn('bash', ['-c', 'set -m; sleep 60 & exec sleep 60'], { cwd: tmpdir(), env: { PATH: process.env.PATH }, detached: true, stdio: 'ignore' }).pid!;
    let hook = 0;
    const kill = process.kill.bind(process);
    try {
      await expect.poll(() => {
        hook = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).split('\n').map((row) => row.trim().split(/\s+/).map(Number))
          .find(([pid, ppid]) => ppid === owner && readLinuxProcStat(pid!)?.pgid === pid)?.[0] ?? 0;
        return hook;
      }, { timeout: 10_000 }).toBeGreaterThan(0);
      const identity = identityOf(readLinuxProcStat(owner)!.startTicks);
      const late: unknown[] = [];
      vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
        if (pid === -owner && signal !== 0 && native.reused.has(owner)) late.push(signal);
        const sent = kill(pid, signal);
        if (pid === (stopped === 'hook' ? hook : -owner) && signal === 'SIGSTOP') native.reused.add(owner);
        return sent;
      });
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
      await expect(terminateServiceOwnerProcessGroup(owner, identity, identity, 10_000, [root], 'reused')).resolves.toBe('terminated');
      expect(native.reused.has(owner)).toBe(true);
      // Its own stop of the group can show up again while it waits for it.
      expect(late.filter((signal) => signal !== 'SIGSTOP' || stopped === 'hook')).toEqual([]);
      expect(readLinuxProcStat(hook)?.state ?? 'X').toMatch(/^[ZX]$/);
      expect(readLinuxProcStat(owner)?.state ?? 'X').not.toMatch(/^[ZX]$/);
    } finally {
      for (const pid of [owner, hook]) if (pid > 0 && readLinuxProcStat(pid)) kill(pid, 'SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('leaves no child that the hook starts when it sees the owner end', async () => {
    await expect(endOwnerOfGroupLeaver((owner) => {
      const identity = identityOf(readLinuxProcStat(owner)!.startTicks);
      Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
      return terminateServiceOwnerProcessGroup(owner, identity, identity, 10_000).finally(() => Object.defineProperty(process, 'platform', platform));
    })).resolves.toEqual({ status: 'terminated', isLeft: false });
  }, 20_000);
});
