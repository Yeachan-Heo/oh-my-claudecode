import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  assignTrees,
  cpuPercent,
  parsePsDuration,
  readProcessTable,
  type PsRun,
  type ProcessRow,
} from '../process-table.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function row(pid: number, ppid: number, cpuSeconds: number | null = 0): ProcessRow {
  return { pid, ppid, rssKb: 100, cpuSeconds, childCpuSeconds: null, ageSeconds: 0, command: `p${pid}` };
}

function table(...rows: ProcessRow[]): Map<number, ProcessRow> {
  return new Map(rows.map((r) => [r.pid, r]));
}

function fakeRun(stdout: string): PsRun {
  return async () => ({ stdout });
}

/** A /proc/<pid>/stat file with the given utime, stime, cutime and cstime, in clock ticks. */
function writeProcStat(
  procRoot: string,
  pid: number,
  ppid: number,
  utime: number,
  stime: number,
  cutime = 0,
  cstime = 0,
): void {
  const fields = Array<string>(50).fill('0');
  fields[0] = 'S';
  fields[1] = String(ppid);
  fields[11] = String(utime);
  fields[12] = String(stime);
  fields[13] = String(cutime);
  fields[14] = String(cstime);
  fields[19] = '1000';
  mkdirSync(join(procRoot, String(pid)), { recursive: true });
  writeFileSync(join(procRoot, String(pid), 'stat'), `${pid} (claude) ${fields.join(' ')}\n`);
}

describe('parsePsDuration', () => {
  it('reads hh:mm:ss', () => {
    expect(parsePsDuration('01:02:03')).toBe(3723);
  });

  it('reads dd-hh:mm:ss', () => {
    expect(parsePsDuration('2-00:00:01')).toBe(172801);
  });

  it('reads mm:ss with hundredths', () => {
    expect(parsePsDuration('3:04.50')).toBe(184.5);
  });

  it('returns null for text that is not a duration', () => {
    expect(parsePsDuration('x')).toBeNull();
    expect(parsePsDuration('2-00:01')).toBeNull();
  });
});

describe('assignTrees', () => {
  it('gives each PID to its nearest root ancestor, the root itself included', () => {
    const t = table(row(10, 1), row(11, 10), row(12, 11));
    const trees = assignTrees(t, [
      { key: 'a', pid: 10 },
      { key: 'b', pid: 11 },
    ]);
    expect([...trees]).toEqual([
      ['a', [10]],
      ['b', [11, 12]],
    ]);
  });

  it('terminates on a parent loop without a root', () => {
    const t = table(row(20, 21), row(21, 20), row(22, 22));
    const trees = assignTrees(t, [{ key: 'a', pid: 99 }]);
    expect(trees.get('a')).toEqual([]);
  });

  it('terminates on a parent loop that reaches a root', () => {
    const t = table(row(30, 31), row(31, 30), row(32, 31));
    const trees = assignTrees(t, [{ key: 'a', pid: 31 }]);
    expect(trees.get('a')).toEqual([30, 31, 32]);
  });

  it('keeps a PID listed under the first key when two roots name it', () => {
    const t = table(row(40, 1));
    const trees = assignTrees(t, [
      { key: 'a', pid: 40 },
      { key: 'b', pid: 40 },
    ]);
    expect(trees.get('a')).toEqual([40]);
    expect(trees.get('b')).toEqual([]);
  });
});

describe('cpuPercent', () => {
  it('gives 100 for a 0.5 s gain in 500 ms', () => {
    const before = table(row(1, 0, 1));
    const after = table(row(1, 0, 1.5));
    expect(cpuPercent(before, after, [1], 500)).toBe(100);
  });

  it('leaves out a PID that is in one sample only', () => {
    const before = table(row(1, 0, 1), row(2, 0, 1));
    const after = table(row(1, 0, 1.5), row(3, 0, 9));
    expect(cpuPercent(before, after, [1, 2, 3], 500)).toBe(100);
  });

  it('leaves out a PID whose CPU time went backwards', () => {
    const before = table(row(1, 0, 5), row(2, 0, 1));
    const after = table(row(1, 0, 4), row(2, 0, 1.5));
    expect(cpuPercent(before, after, [1, 2], 500)).toBe(100);
  });

  it('returns null when no PID can be measured or the interval is not positive', () => {
    const before = table(row(1, 0, null));
    const after = table(row(1, 0, 1));
    expect(cpuPercent(before, after, [1], 500)).toBeNull();
    expect(cpuPercent(before, after, [], 500)).toBeNull();
    expect(cpuPercent(table(row(1, 0, 1)), table(row(1, 0, 2)), [1], 0)).toBeNull();
  });
});

describe('readProcessTable', () => {
  it('reads nothing on Windows and returns null', async () => {
    const run = vi.fn(fakeRun(''));
    expect(await readProcessTable({ run, platform: 'win32' })).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it('returns null when ps fails or times out', async () => {
    const run: PsRun = async () => {
      throw new Error('timed out');
    };
    expect(await readProcessTable({ run, platform: 'darwin' })).toBeNull();
  });

  it('runs ps with the fixed columns, the locale pinned and the time limits', async () => {
    const run = vi.fn(fakeRun('1 0 0 0:00.00 00:01 init\n'));
    await readProcessTable({ run, platform: 'darwin' });
    expect(run).toHaveBeenCalledWith(
      'ps',
      ['-axo', 'pid=,ppid=,rss=,time=,etime=,comm='],
      expect.objectContaining({ encoding: 'utf8', timeout: 2000, maxBuffer: 16 * 1024 * 1024 }),
    );
    expect(run.mock.calls[0][2].env.LC_ALL).toBe('C');
  });

  it('keeps commands with spaces whole', async () => {
    const stdout = '  4242     1  2048 0:01.50       03:04 Google Chrome Helper\n';
    const t = await readProcessTable({ run: fakeRun(stdout), platform: 'darwin' });
    expect(t?.get(4242)).toEqual({
      pid: 4242,
      ppid: 1,
      rssKb: 2048,
      cpuSeconds: 1.5,
      childCpuSeconds: null,
      ageSeconds: 184,
      command: 'Google Chrome Helper',
    });
  });

  it('keeps a row whose time field is not in the expected format, with cpuSeconds null', async () => {
    const stdout = '7 1 10 - 00:05 tool\n';
    const t = await readProcessTable({ run: fakeRun(stdout), platform: 'darwin' });
    expect(t?.get(7)?.cpuSeconds).toBeNull();
    expect(t?.get(7)?.ageSeconds).toBe(5);
  });

  it('reads CPU time from /proc on Linux', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'omc-process-table-'));
    roots.push(procRoot);
    writeProcStat(procRoot, 5, 1, 150, 50);
    const stdout = '5 1 300 0:02 00:10 node\n6 1 300 0:02 00:10 gone\n';
    const t = await readProcessTable({ run: fakeRun(stdout), platform: 'linux', procRoot });
    expect(t?.get(5)?.cpuSeconds).toBe(2);
    expect(t?.get(6)?.cpuSeconds).toBeNull();
  });

  it('reads the CPU time of reaped children (cutime and cstime) from /proc on Linux', async () => {
    const procRoot = mkdtempSync(join(tmpdir(), 'omc-process-table-'));
    roots.push(procRoot);
    writeProcStat(procRoot, 5, 1, 150, 50, 300, 100);
    const stdout = '5 1 300 0:02 00:10 node\n6 1 300 0:02 00:10 gone\n';
    const t = await readProcessTable({ run: fakeRun(stdout), platform: 'linux', procRoot });
    expect(t?.get(5)?.childCpuSeconds).toBe(4);
    expect(t?.get(6)?.childCpuSeconds).toBeNull();
  });

  it('returns null for a line that does not parse, for a bad age, and for no rows', async () => {
    expect(await readProcessTable({ run: fakeRun('1 0 0 0:00 00:01 a\nnot a row\n'), platform: 'darwin' })).toBeNull();
    expect(await readProcessTable({ run: fakeRun('1 0 0 0:00 soon a\n'), platform: 'darwin' })).toBeNull();
    expect(await readProcessTable({ run: fakeRun(''), platform: 'darwin' })).toBeNull();
  });
});
