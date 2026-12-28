import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({
  environPid: 0,
  statPid: 0,
  statReads: 0,
  failStatAfter: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realReadFileSync = actual.readFileSync;
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      const path = String(args[0]);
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

import { inspectScaleUpDescendants, SCALE_UP_DESCENDANT_ENV_KEY } from '../scale-up-descendants.js';

const children: ChildProcess[] = [];

afterEach(() => {
  fault.environPid = 0;
  fault.statPid = 0;
  fault.statReads = 0;
  fault.failStatAfter = 0;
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
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        env: { ...process.env, [SCALE_UP_DESCENDANT_ENV_KEY]: marker },
        stdio: 'ignore',
      });
      children.push(child);
      if (!child.pid) throw new Error('child did not start');
      fault.environPid = child.pid;
      fault.statPid = child.pid;
      fault.statReads = 0;
      fault.failStatAfter = 1;

      const result = inspectScaleUpDescendants(marker);
      expect(result).toMatchObject({ status: 'unknown', pids: [child.pid] });
    },
  );
});
