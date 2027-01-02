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
  emptyEnvironPid: 0,
  afterEmptyEnviron: '' as '' | 'gone' | 'exiting' | 'reused',
  statusPid: 0,
  afterStatus: '' as '' | 'gone' | 'reused' | 'running',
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
      if (fault.emptyEnvironPid && path === `/proc/${fault.emptyEnvironPid}/environ`) {
        fault.statReads = 1;
        return '';
      }
      if (fault.emptyEnvironPid && fault.statReads && path === `/proc/${fault.emptyEnvironPid}/stat`) {
        if (fault.afterEmptyEnviron === 'gone') throw Object.assign(new Error('ESRCH: simulated exit'), { code: 'ESRCH' });
        const stat = String(realReadFileSync(path, 'utf8'));
        const close = stat.lastIndexOf(')') + 2;
        const fields = stat.slice(close).split(' ');
        if (fault.afterEmptyEnviron === 'exiting') fields[6] = String(Number(fields[6]) | 0x4);
        if (fault.afterEmptyEnviron === 'reused') fields[19] = String(Number(fields[19]) + 1);
        return stat.slice(0, close) + fields.join(' ');
      }
      if (fault.statusPid && path === `/proc/${fault.statusPid}/status`) {
        fault.statReads = 1;
        if (fault.afterStatus === 'gone') throw Object.assign(new Error('ENOENT: simulated exit'), { code: 'ENOENT' });
        const other = (process.getuid?.() ?? 0) + 1;
        return `Name:\tother\nUid:\t${other}\t${other}\t${other}\t${other}\n`;
      }
      if (fault.statusPid && fault.statReads && fault.afterStatus === 'reused' && path === `/proc/${fault.statusPid}/stat`) {
        const stat = String(realReadFileSync(path, 'utf8'));
        const close = stat.lastIndexOf(')') + 2;
        const fields = stat.slice(close).split(' ');
        fields[19] = String(Number(fields[19]) + 1);
        return stat.slice(0, close) + fields.join(' ');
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

function spawnChild(marker?: string, command = [process.execPath, '-e', 'setInterval(() => {}, 1000)']): number {
  const child = spawn(command[0]!, command.slice(1), {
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
  fault.emptyEnvironPid = 0;
  fault.afterEmptyEnviron = '';
  fault.statusPid = 0;
  fault.afterStatus = '';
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

  it.skipIf(process.platform !== 'linux').each(['gone', 'exiting', 'reused'] as const)(
    'scans again when a process with an empty environment turns out to be %s',
    async (after) => {
      const marker = `scale-up-empty-${after}-${process.pid}`;
      // One thread only: a process whose first thread ends while another one runs is not exiting.
      const parent = spawnChild(undefined, ['sleep', '1000']);
      const pid = spawnChild(marker);
      await vi.waitFor(() => {
        expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).toContain(`${SCALE_UP_DESCENDANT_ENV_KEY}=${marker}`);
      }, { timeout: 5_000 });
      // The process forked the marked child after the list was read and exited while its environment was read.
      fault.procEntries = [String(parent)];
      fault.emptyEnvironPid = parent;
      fault.afterEmptyEnviron = after;

      expect(inspectScaleUpDescendants(marker, testStartIdentity())).toEqual({ status: 'alive', pids: [pid] });
    },
  );

  it.skipIf(process.platform !== 'linux').each(['gone', 'reused'] as const)(
    'scans again when the PID of an unreadable process is %s once its user is read',
    async (after) => {
      const marker = `scale-up-user-${after}-${process.pid}`;
      const parent = spawnChild();
      const pid = spawnChild(marker);
      await vi.waitFor(() => {
        expect(readFileSync(`/proc/${pid}/environ`, 'utf8')).toContain(`${SCALE_UP_DESCENDANT_ENV_KEY}=${marker}`);
      }, { timeout: 5_000 });
      // The process hid its environment, forked the marked child after the list was read, and exited.
      fault.procEntries = [String(parent)];
      fault.environPid = parent;
      fault.statusPid = parent;
      fault.afterStatus = after;

      expect(inspectScaleUpDescendants(marker, testStartIdentity())).toEqual({ status: 'alive', pids: [pid] });
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'rules out an unreadable process of another user in one scan',
    () => {
      const running = spawnChild();
      fault.procEntries = [String(running)];
      fault.environPid = running;
      fault.statusPid = running;
      fault.afterStatus = 'running';
      expect(inspectScaleUpDescendants(`scale-up-other-user-${process.pid}`, testStartIdentity())).toEqual({ status: 'stopped' });
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'rules out a running process with an empty environment in one scan',
    () => {
      const running = spawnChild();
      fault.procEntries = [String(running)];
      fault.emptyEnvironPid = running;
      expect(inspectScaleUpDescendants(`scale-up-empty-${process.pid}`, testStartIdentity())).toEqual({ status: 'stopped' });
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
    'blocks a graceful shutdown while a process without the marker runs in the group of a dead operation',
    async () => {
      const start = testStartIdentity();
      // The operation is the leader of its group. Its child clears the environment and outlives it.
      const operation = spawn('sh', ['-c', 'env -i sleep 60 & echo $!; read line'], {
        detached: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      children.push(operation);
      const group = operation.pid!;
      const orphan = Number(await new Promise<string>(resolve => operation.stdout!.once('data', chunk => resolve(String(chunk)))));
      try {
        const marker = `scale-up-cleared-${process.pid}`;
        const now = new Date().toISOString();
        const decide = (process_groups: number[], force = false) => decideDeadOwnerActiveFences(
          { active_scale_up: {
            operation_id: 'cleared', phase: 'effects', pid: 2_147_483_647, process_started_at: start,
            descendant_marker: marker, process_groups, state_revision: 1, created_at: now, updated_at: now,
          } },
          { epoch: 1, nonce: 'owner', pid: 2_147_483_647, process_started_at: start },
          force,
        );
        // A parent in the same session can be a subreaper that adopted the child.
        expect(inspectScaleUpDescendants(marker, start, undefined, 'scale_up', [group]))
          .toMatchObject({ status: 'unknown', pids: expect.arrayContaining([orphan]) });

        operation.kill('SIGKILL');
        await new Promise(resolve => operation.once('exit', resolve));
        const blocked = decide([group]);
        expect(blocked.block.active_scale_up).toBe(true);
        expect(blocked.detail?.active_scale_up).toContain(`proc_unmarked_in_operation_group:${orphan}`);
        expect(decide([group], true).release.active_scale_up).toBe(true);

        process.kill(orphan, 'SIGKILL');
        await vi.waitFor(() => expect(decide([group]).release.active_scale_up).toBe(true), { timeout: 5_000 });
      } finally {
        try {
          process.kill(-group, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'holds a child of the inspecting process, but not its parents, against an operation in the same group',
    async () => {
      const stat = (pid: number) => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ');
      const child = spawn('sleep', ['60'], { stdio: 'ignore' });
      children.push(child);
      await new Promise(resolve => child.once('spawn', resolve));
      expect(stat(child.pid!)[2]).toBe(stat(process.pid)[2]);
      // Without a start time nothing counts as older than the operation.
      const groups = [Number(stat(process.pid)[2]), Number(stat(process.ppid)[2])];
      const state = inspectScaleUpDescendants(`scale-up-own-${process.pid}`, undefined, undefined, 'scale_up', groups);
      const reported = state.status === 'stopped' ? [] : state.pids ?? [];
      // The child could be a hook that this process adopted as a subreaper.
      expect(state.status).toBe('unknown');
      expect(reported).toContain(child.pid);
      expect(reported).not.toContain(process.pid);
      expect(reported).not.toContain(process.ppid);
    },
  );

  it.skipIf(process.platform !== 'linux').each([
    ['does not wait for a marked %s', 'git-credential-cache--daemon', 'marked'],
    ['does not wait for a marked %s', '/usr/bin/gpg-agent', 'marked'],
    ['does not wait for a marked %s', 'ssh: /tmp/a b/socket [mux]', 'marked'],
    ['does not wait for an unmarked %s in the group of the operation', 'ssh-agent', 'group'],
    ['does not wait for an unmarked %s in a directory of the operation', 'watchman', 'root'],
    ['does not wait for a %s with an environment that cannot be read', 'gpg-agent', 'hidden'],
    ['waits for a marked %s', 'git-credential-helper', 'marked'],
  ] as const)('%s: %s (%s)', async (name, program, how) => {
    const marker = `scale-up-agent-${process.pid}`;
    const root = mkdtempSync(join(tmpdir(), 'omc-agent-'));
    try {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        argv0: program, cwd: root, detached: true, stdio: 'ignore',
        env: { ...process.env, ...(how === 'marked' ? { [SCALE_UP_DESCENDANT_ENV_KEY]: marker } : {}) },
      });
      children.push(child);
      await vi.waitFor(() => expect(readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').split('\0')[0]).toBe(program), { timeout: 5_000 });
      if (how === 'hidden') fault.environPid = child.pid!;
      const groups = how === 'group' ? [child.pid!] : [];
      const roots = how === 'root' ? [root] : [];
      // Processes of other programs can come and go during a scan.
      await vi.waitFor(() => {
        expect(inspectScaleUpDescendants(marker, testStartIdentity(), undefined, 'scale_up', groups, roots))
          .toEqual(name.startsWith('waits') ? { status: 'alive', pids: [child.pid] } : { status: 'stopped' });
      }, { timeout: 10_000 });
      expect(child.exitCode).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('releases the fence of an ended scale-up while only the credential cache of Git is left', async () => {
    const marker = `scale-up-cache-${process.pid}`;
    const dir = mkdtempSync(join(tmpdir(), 'omc-cache-'));
    try {
      const pid = spawnChild(marker, ['git', 'credential-cache--daemon', join(dir, 'socket')]);
      await vi.waitFor(() => expect(statSync(join(dir, 'socket')).isSocket()).toBe(true), { timeout: 5_000 });
      const now = new Date().toISOString();
      const fence = {
        operation_id: 'cache', phase: 'effects', pid: 2_147_483_647, process_started_at: 'linux:999999999999',
        first_process_started_at: testStartIdentity(), descendant_marker: marker, workers: [], state_revision: 3,
        created_at: now, updated_at: now,
      };
      await vi.waitFor(() => {
        expect(decideDeadOwnerActiveFences(
          { active_scale_down: fence as never }, { epoch: 1, nonce: 'owner', pid: 2_147_483_647, process_started_at: 'linux:1' },
        ).block.active_scale_down).toBeFalsy();
      }, { timeout: 10_000 });
      expect(readLinuxProcStat(pid)?.exiting).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
