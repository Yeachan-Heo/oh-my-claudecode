import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  environPid: 0,
  statPid: 0,
  statReads: 0,
  failStatAfter: 0,
  procEntries: null as string[] | null,
  readPaths: [] as string[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realReadFileSync = actual.readFileSync;
  const realReaddirSync = actual.readdirSync;
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof realReaddirSync>) => {
      if (fault.procEntries && String(args[0]) === '/proc') {
        // One stale list; the next read is the real one.
        const stale = fault.procEntries;
        fault.procEntries = null;
        return stale;
      }
      return realReaddirSync(...args);
    }) as typeof realReaddirSync,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      const path = String(args[0]);
      fault.readPaths.push(path);
      if (fault.environPid && path === `/proc/${fault.environPid}/environ`) {
        throw Object.assign(new Error('EIO: simulated environ read failure'), { code: 'EIO' });
      }
      if (fault.statPid && path === `/proc/${fault.statPid}/stat`) {
        fault.statReads += 1;
        if (fault.statReads > fault.failStatAfter) {
          throw Object.assign(new Error('EIO: simulated stat recheck failure'), { code: 'EIO' });
        }
      }
      return realReadFileSync(...args);
    }) as typeof realReadFileSync,
  };
});

import {
  inspectScaleUpDescendants, readLinuxProcStat, SCALE_UP_DESCENDANT_ENV_KEY,
} from '../scale-up-descendants.js';
import { decideDeadOwnerActiveFences } from '../runtime-owner-shutdown.js';

const children: ChildProcess[] = [];

/** Leaves out processes older than this test, such as a user service manager whose environment is unreadable. */
function testStartIdentity(): string {
  const stat = readLinuxProcStat(process.pid);
  if (!stat) throw new Error('test process stat unavailable');
  return `linux:${stat.startTicks}`;
}

function spawnChild(marker?: string): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    env: { ...process.env, ...(marker ? { [SCALE_UP_DESCENDANT_ENV_KEY]: marker } : {}) },
    stdio: 'ignore',
  });
  children.push(child);
  if (!child.pid) throw new Error('child did not start');
  return child.pid;
}

afterEach(() => {
  fault.environPid = 0;
  fault.statPid = 0;
  fault.statReads = 0;
  fault.failStatAfter = 0;
  fault.procEntries = null;
  fault.readPaths = [];
  for (const child of children.splice(0)) {
    try {
      child.kill('SIGKILL');
    } catch {
      // best-effort cleanup
    }
  }
});

describe('scale-up descendant inspection', () => {
  it.skipIf(process.platform !== 'linux')(
    'reports unknown when the environ read fails and the stat recheck throws',
    () => {
      const marker = `scale-up-recheck-${process.pid}`;
      const pid = spawnChild(marker);
      fault.environPid = pid;
      fault.statPid = pid;
      fault.statReads = 0;
      fault.failStatAfter = 1;

      const result = inspectScaleUpDescendants(marker, testStartIdentity());
      expect(result).toMatchObject({ status: 'unknown', pids: [pid] });
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'finds a live descendant that the first /proc list left out when a listed PID has exited',
    async () => {
      const marker = `scale-up-snapshot-${process.pid}`;
      const pid = spawnChild(marker);
      await vi.waitFor(() => {
        expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).toContain(`${SCALE_UP_DESCENDANT_ENV_KEY}=${marker}`);
      }, { timeout: 5_000 });
      // The snapshot contains a PID that exited before its stat was read, while the marker child that
      // process forked is not in the snapshot.
      fault.procEntries = ['2147483647'];
      expect(inspectScaleUpDescendants(marker, testStartIdentity())).toEqual({ status: 'alive', pids: [pid] });
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'keeps a resumed scale-down blocked while a child of its first attempt cannot be read',
    () => {
      const marker = `scale-down-resumed-${process.pid}`;
      fault.environPid = spawnChild(marker);
      const now = new Date().toISOString();
      const fence = {
        operation_id: 'resumed', phase: 'effects', pid: 2_147_483_647, process_started_at: 'linux:999999999999',
        first_process_started_at: testStartIdentity(), descendant_marker: marker, workers: [], state_revision: 3,
        created_at: now, updated_at: now,
      };
      const decision = decideDeadOwnerActiveFences(
        { active_scale_down: fence as never },
        { epoch: 1, nonce: 'owner', pid: 2_147_483_647, process_started_at: 'linux:1' },
      );
      expect(decision.block.active_scale_down).toBe(true);
      expect(decision.detail?.active_scale_down).toContain(`proc_environ_unreadable:${fault.environPid}`);
    },
  );

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)(
    'does not call a scaling operation stopped while a child of this user hides its environment',
    async () => {
      const marker = `scale-up-nondumpable-${process.pid}`;
      const dir = mkdtempSync(join(tmpdir(), 'omc-nondumpable-'));
      try {
        // The kernel makes a process non-dumpable when its program file is not readable: root then owns its environ file.
        const program = join(dir, 'node');
        copyFileSync(process.execPath, program);
        chmodSync(program, 0o111);
        const child = spawn(program, ['-e', 'setInterval(() => {}, 1000)'], {
          env: { ...process.env, [SCALE_UP_DESCENDANT_ENV_KEY]: marker }, stdio: 'ignore',
        });
        children.push(child);
        await vi.waitFor(() => expect(statSync(`/proc/${child.pid}/environ`).uid).not.toBe(process.getuid?.()), { timeout: 5_000 });

        const result = inspectScaleUpDescendants(marker, testStartIdentity());
        expect(result.status).toBe('unknown');
        expect(result).toMatchObject({ pids: expect.arrayContaining([child.pid]) });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'does not read a process again that the scan before an exit ruled out',
    async () => {
      const marker = `scale-up-repeat-${process.pid}`;
      const unrelated = spawnChild();
      const pid = spawnChild(marker);
      await vi.waitFor(() => {
        expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).toContain(`${SCALE_UP_DESCENDANT_ENV_KEY}=${marker}`);
      }, { timeout: 5_000 });
      fault.procEntries = [String(unrelated), '2147483647'];
      fault.readPaths = [];

      expect(inspectScaleUpDescendants(marker, testStartIdentity())).toEqual({ status: 'alive', pids: [pid] });
      expect(fault.readPaths.filter(path => path === `/proc/${unrelated}/environ`)).toHaveLength(1);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'reports a live descendant although an earlier process cannot be read',
    async () => {
      const marker = `scale-up-hidden-${process.pid}`;
      fault.environPid = spawnChild();
      const pid = spawnChild(marker);

      // The child shows its own environment only once it has executed.
      await vi.waitFor(() => {
        expect(inspectScaleUpDescendants(marker, testStartIdentity())).toEqual({ status: 'alive', pids: [pid] });
      }, { timeout: 5_000 });
    },
  );
});
