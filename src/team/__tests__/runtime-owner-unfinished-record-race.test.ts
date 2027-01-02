// The record of an unfinished shutdown while several processes write it.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireFileLockSync, releaseFileLockSync } from '../../lib/file-lock.js';
import type { OwnerGroupMember } from '../runtime-owner-fenced-hooks.js';
import { terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { terminateWindowsOwnerTree } from '../runtime-owner-process-tree-windows.js';
import { unfinishedHooksOf } from '../runtime-owner-unfinished-hooks.js';
import { RESIDENT_RUNTIME_INSTANCE_ENV_KEY, readLinuxProcStat } from '../scale-up-descendants.js';
import { canonicalTeamStatePath, TeamPaths } from '../state-paths.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

vi.mock('../../platform/windows-process-table.js', async (original) => ({
  ...await original<typeof import('../../platform/windows-process-table.js')>(), readWindowsProcessTableSync: () => new Map(),
}));

const DEAD_OWNER_PID = 2_147_483_647;
const INSTANCE_ID = 'record-race-instance';
const MARKER = `${RESIDENT_RUNTIME_INSTANCE_ENV_KEY}=${INSTANCE_ID}`;

describe.runIf(process.platform === 'linux')('the record of unfinished hooks with several writers', () => {
  let root: string;
  const children: ChildProcess[] = [];
  const startedAt = currentProcessStartIdentity()!;
  const recordOf = () => unfinishedHooksOf(DEAD_OWNER_PID, startedAt, [root], INSTANCE_ID);
  const folder = (): string => dirname(canonicalTeamStatePath(root, TeamPaths.unfinishedHooks('any')));
  const entry = (pid: number): OwnerGroupMember => ({ pid, session: pid, startTicks: 1, hookMarker: MARKER });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-record-race-')));
    // The state of a folder without a repository is in the home directory, which other tests share.
    execFileSync('git', ['init', '-q'], { cwd: root });
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps every hook that four processes add at the same time', async () => {
    const module = pathToFileURL(join(import.meta.dirname, '..', 'runtime-owner-unfinished-hooks.ts')).href;
    const script = join(root, 'writer.mts');
    writeFileSync(script, `
      import { unfinishedHooksOf } from ${JSON.stringify(module)};
      const first = Number(process.argv[2]);
      const record = unfinishedHooksOf(${DEAD_OWNER_PID}, ${JSON.stringify(startedAt)}, [${JSON.stringify(root)}], ${JSON.stringify(INSTANCE_ID)});
      console.log('ready');
      process.stdin.once('data', () => {
        for (let pid = first; pid < first + 50; pid++) record.add([{ pid, session: pid, startTicks: 1, hookMarker: ${JSON.stringify(MARKER)} }]);
        process.exit(0);
      });
    `);
    const starts = [1_000, 2_000, 3_000, 4_000];
    const writers = starts.map((first) => spawn(process.execPath, ['--import', 'tsx', script, String(first)], { stdio: ['pipe', 'pipe', 'inherit'] }));
    children.push(...writers);
    await Promise.all(writers.map((writer) => once(writer.stdout!, 'data')));
    const ends = writers.map((writer) => once(writer, 'exit'));
    for (const writer of writers) writer.stdin!.write('go');
    expect((await Promise.all(ends)).map(([code]) => code)).toEqual([0, 0, 0, 0]);
    expect(Array.from(recordOf().read().keys()).sort((a, b) => a - b))
      .toEqual(starts.flatMap((first) => Array.from({ length: 50 }, (_, index) => first + index)));
    expect(readdirSync(folder())).toHaveLength(1);
  }, 90_000);

  it('takes out only the hooks that have ended', () => {
    recordOf().add([entry(1_000), entry(2_000)]);
    recordOf().add([{ ...entry(3_000), startTicks: 2 }]);
    // The PID of the last one is known with another start time.
    expect(Array.from(recordOf().remove([entry(1_000), entry(3_000)]).keys())).toEqual([2_000, 3_000]);
    expect(Array.from(recordOf().read().keys())).toEqual([2_000, 3_000]);
    expect(recordOf().remove(recordOf().read().values()).size).toBe(0);
    expect(readdirSync(folder())).toEqual([]);
  });

  /** The lock of the record, held by a process that runs. */
  const holdLock = () => acquireFileLockSync(`${canonicalTeamStatePath(root, TeamPaths.unfinishedHooks(readdirSync(folder())[0]!.replace(/\.json.*$/, '')))}.lock`)!;
  const startHook = async (): Promise<OwnerGroupMember> => {
    const hook = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { cwd: tmpdir(), env: {}, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(hook);
    await once(hook.stdout!, 'data');
    return { ...entry(hook.pid!), startTicks: readLinuxProcStat(hook.pid!)!.startTicks, startedByGit: true };
  };

  it('does not take the first entries for missing while another process still adds them', () => {
    recordOf().add([entry(1_000)]);
    const lock = holdLock();
    expect(recordOf().read().size).toBe(1);
    rmSync(join(folder(), readdirSync(folder()).find((name) => name.endsWith('.json'))!));
    try {
      expect(() => recordOf().remove([])).toThrow('Failed to acquire file lock');
    } finally {
      releaseFileLockSync(lock);
    }
    expect(recordOf().remove([]).size).toBe(0);
  });

  it('does not report the end while the record cannot be updated, and ends the added hook later', async () => {
    const known = await startHook();
    const late = await startHook();
    recordOf().add([known]);
    const terminate = () => terminateServiceOwnerProcessGroup(DEAD_OWNER_PID, startedAt, currentStrictProcessStartIdentity()!, 1_000, [root], INSTANCE_ID);
    const kill = process.kill.bind(process);
    let lock: ReturnType<typeof holdLock> | undefined;
    const spied = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === known.pid && signal === 'SIGKILL' && !lock) {
        recordOf().add([late]);
        lock = holdLock();
      }
      return kill(pid, signal);
    });
    try {
      await expect(terminate()).resolves.toBe('unknown');
    } finally {
      spied.mockRestore();
      releaseFileLockSync(lock!);
    }
    expect(readLinuxProcStat(late.pid)?.state).toMatch(/^[^ZX]$/);
    await expect(terminate()).resolves.toBe('terminated');
    expect(readLinuxProcStat(late.pid)?.state ?? 'X').toMatch(/^[ZX]$/);
    expect(readdirSync(folder())).toEqual([]);
  }, 30_000);

  it('ends a hook too that another process adds while the shutdown runs', async () => {
    const known = await startHook();
    const late = await startHook();
    recordOf().add([known]);
    const kill = process.kill.bind(process);
    const spied = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === known.pid && signal === 'SIGKILL') recordOf().add([late]);
      return kill(pid, signal);
    });
    try {
      await expect(terminateServiceOwnerProcessGroup(DEAD_OWNER_PID, startedAt, currentStrictProcessStartIdentity()!, 10_000, [root], INSTANCE_ID)).resolves.toBe('terminated');
    } finally {
      spied.mockRestore();
    }
    expect([known, late].map(({ pid }) => readLinuxProcStat(pid)?.state ?? 'X').filter((state) => /^[^ZX]$/.test(state))).toEqual([]);
    expect(readdirSync(folder())).toEqual([]);
  }, 30_000);

  it.each([[2, 'already-dead'], [Infinity, 'unknown']])('tries again on Windows when the record cannot be updated %s times, and answers %s', async (failures, answer) => {
    let calls = 0;
    const remove = () => {
      if (++calls <= failures) throw new Error('Failed to acquire file lock');
      return new Map<string, string>();
    };
    await expect(terminateWindowsOwnerTree(DEAD_OWNER_PID, '1000', 400, [], { read: () => new Map(), add: () => {}, remove })).resolves.toBe(answer);
    expect(calls).toBeGreaterThan(2);
  });
});
