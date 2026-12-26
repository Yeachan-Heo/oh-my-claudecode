import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  captureOpenLocks, DARWIN_CAPTURE_BUDGET_MS, signalTrackedWriters, trackedWriters,
} from '../drain-platform.js';

describe('Team drain Darwin platform probes', () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function scratchFixture(): { scratch: string; common: string } {
    root = mkdtempSync(join(tmpdir(), 'omc-drain-darwin-'));
    const common = join(root, 'common');
    const dir = join(root, 'worktree');
    mkdirSync(common, { recursive: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'commondir'), '../common\n');
    const scratch = join(dir, 'omc-drain-ABC123');
    mkdirSync(scratch);
    return { scratch, common };
  }

  it('bounds all Darwin ps and lsof probes by one total budget', () => {
    const { scratch } = scratchFixture();
    let clock = 1000;
    const calls: Array<{ command: string; timeout: number | undefined }> = [];
    const fakeSpawn = ((command: string, _args: string[], options: { timeout?: number }) => {
      calls.push({ command, timeout: options.timeout });
      if (command === 'ps') {
        clock += 100;
        return { status: 0, stdout: '101 10 git\n102 10 git\n103 10 git\n' };
      }
      clock += options.timeout ?? 0;
      return { status: 0, stdout: '' };
    }) as unknown as typeof spawnSync;

    captureOpenLocks(scratch, 10, {
      platform: 'darwin',
      spawnSync: fakeSpawn,
      now: () => clock,
    });

    expect(calls[0]?.command).toBe('ps');
    expect(calls[0]?.timeout).toBeLessThanOrEqual(DARWIN_CAPTURE_BUDGET_MS);
    const lsof = calls.filter(call => call.command.includes('lsof'));
    expect(lsof).toHaveLength(1);
    expect(lsof[0]?.timeout).toBeLessThanOrEqual(DARWIN_CAPTURE_BUDGET_MS - 100);
    expect(lsof[0]?.timeout).toBeGreaterThan(0);
  });

  it('still pins a writable lock reported by a bounded Darwin lsof probe', () => {
    const { scratch, common } = scratchFixture();
    const lock = join(common, 'refs/heads/probe.lock');
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, '');
    const inode = lstatSync(lock, { bigint: true }).ino;
    const fakeSpawn = ((command: string) => {
      if (command === 'ps') return { status: 0, stdout: '101 10 git\n' };
      return { status: 0, stdout: `p101\nf3\naw\ni${inode}\nn${lock}\n` };
    }) as unknown as typeof spawnSync;

    captureOpenLocks(scratch, 10, { platform: 'darwin', spawnSync: fakeSpawn, now: () => 1000 });

    expect(lstatSync(join(scratch, 'open/refs/heads/probe.lock'), { bigint: true }).ino).toBe(inode);
  });

  it('tracks reservation-marked Darwin writers in separate process groups', () => {
    const { scratch } = scratchFixture();
    const marker = `OMC_DRAIN_RESERVATION=${scratch}`;
    const ps = [
      `101 10 S    git -C repo commit --all ${marker} PATH=/usr/bin`,
      `102 10 Z    sh -c sleep ${marker}`,
      `103 11 S    git update-ref refs/heads/x HEAD ${marker}`,
      `104 12 S    sleep 60 OMC_DRAIN_RESERVATION=${scratch}-suffix`,
      `105 13 S    git update-ref refs/heads/y HEAD OMC_DRAIN_RESERVATION=/tmp/other`,
    ].join('\n');
    const fakeSpawn = (() => ({ status: 0, stdout: ps })) as unknown as typeof spawnSync;

    const writers = trackedWriters(scratch, undefined, { platform: 'darwin', spawnSync: fakeSpawn });
    expect(writers.map(writer => writer.pid)).toEqual([101, 103]);

    const killed: Array<[number, NodeJS.Signals]> = [];
    signalTrackedWriters(scratch, 'SIGTERM', 10, {
      platform: 'darwin',
      spawnSync: fakeSpawn,
      kill: (pid, signal) => killed.push([pid, signal]),
    });
    expect(killed).toEqual([[103, 'SIGTERM']]);
  });
});
