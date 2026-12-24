import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sampleProcess } from '../proc-sample.js';

describe('sampleProcess', () => {
  let procRoot: string;

  beforeEach(() => {
    procRoot = mkdtempSync(join(tmpdir(), 'omc-proc-'));
    mkdirSync(join(procRoot, '4242'));
    // utime 150 and stime 70 are fields 14 and 15; the command name may contain spaces and parentheses.
    writeFileSync(
      join(procRoot, '4242', 'stat'),
      '4242 (node (daemon)) S 1 4242 4242 0 -1 4194560 100 0 0 0 150 70 0 0 20 0 11 0 12345 0 0\n',
    );
    writeFileSync(join(procRoot, '4242', 'wchan'), 'futex_wait_queue');
    writeFileSync(join(procRoot, '4242', 'status'), 'Name:\tnode\nState:\tS (sleeping)\nVmRSS:\t   20480 kB\n');
  });

  afterEach(() => {
    rmSync(procRoot, { recursive: true, force: true });
  });

  it('reads the state, CPU ticks, wait channel and resident memory of a process', () => {
    expect(sampleProcess(4242, procRoot, 1000)).toEqual({
      pid: 4242,
      state: 'S',
      wchan: 'futex_wait_queue',
      cpuTicks: 220,
      rssKb: 20480,
      sampledAt: 1000,
    });
  });

  it('returns null for a process that does not exist', () => {
    expect(sampleProcess(999999, procRoot)).toBeNull();
  });
});
