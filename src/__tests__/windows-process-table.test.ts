import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import {
  WINDOWS_PROCESS_TABLE_TIMEOUT_MS,
  parseWindowsProcessTable,
  readWindowsProcessRecords,
  readWindowsProcessTable,
  readWindowsProcessTableSync,
  windowsChildrenOf,
} from '../platform/windows-process-table.js';
import { currentStrictProcessStartIdentity } from '../team/team-owner-epoch.js';

// Row 0 is the System Idle Process, which Windows always lists. Pid 4242 is the pane root; 4243 its child with a start
// time; 4300 a child whose start time was not reported; 5000 an unrelated process whose parent is not listed.
const TABLE_TEXT = '0 0\n4 0\n4242 100 1795000000123\n4243 4242 1795000000456\n4300 4242\n5000 1 1795000000999\n';

// Pid 4242 is the root, started at 1000. 5000 is an orphan: its parent exited, and a process that started at 1000 took the
// PID 4242. 5001 started after 5000, under it. 4243 is a child of the root; 4244 is listed under 4243 but started before it;
// 4245 is a valid child of 4243.
const ORPHAN_TABLE_TEXT = '4242 100 1000\n5000 4242 500\n5001 5000 600\n4243 4242 2000\n4244 4243 1500\n4245 4243 3000\n';

describe('parseWindowsProcessTable', () => {
  it('reads the parent PID and the start ticks of each row, and no ticks when the row has none', () => {
    const table = parseWindowsProcessTable(TABLE_TEXT);
    expect(table?.get(4243)).toEqual({ ppid: 4242, startTicks: '1795000000456' });
    expect(table?.get(4300)).toEqual({ ppid: 4242, startTicks: null });
    expect(table?.get(4)).toEqual({ ppid: 0, startTicks: null });
  });

  it('skips the row of PID 0, the System Idle Process, whatever its parent, and keeps the rest of the table', () => {
    expect([...parseWindowsProcessTable('0 0\n0 4\n4242 100 7\n')!.keys()]).toEqual([4242]);
    expect(parseWindowsProcessTable(TABLE_TEXT)?.has(0)).toBe(false);
  });

  it('ignores blank lines and CRLF line endings', () => {
    const table = parseWindowsProcessTable('\r\n4242 100 7\r\n\r\n4243 4242 8\r\n');
    expect([...table!.keys()]).toEqual([4242, 4243]);
  });

  it('returns null, never a partial table, for a garbled line, or when no process is listed', () => {
    expect(parseWindowsProcessTable('4242 100 7\nnot a row\n')).toBeNull();
    expect(parseWindowsProcessTable('4242 100 7 8\n')).toBeNull();
    expect(parseWindowsProcessTable('')).toBeNull();
    expect(parseWindowsProcessTable('\n\n')).toBeNull();
    expect(parseWindowsProcessTable('0 0\n')).toBeNull();
  });
});

describe('readWindowsProcessTable', () => {
  it('reads the table with one powershell call that lists Win32_Process, bounded by the timeout', async () => {
    const run = vi.fn(async (_file: string, _args: string[], _options: { timeout: number }) => ({ stdout: TABLE_TEXT }));
    const table = await readWindowsProcessTable(run);
    expect(table?.get(4243)?.ppid).toBe(4242);
    expect(run).toHaveBeenCalledTimes(1);
    const [file, args, options] = run.mock.calls[0] as unknown as [string, string[], { timeout: number }];
    expect(file).toBe('powershell');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(args[3]).toContain('Get-CimInstance Win32_Process');
    expect(options.timeout).toBe(WINDOWS_PROCESS_TABLE_TIMEOUT_MS);
    expect(WINDOWS_PROCESS_TABLE_TIMEOUT_MS).toBe(5000);
  });

  it('returns null when the call cannot start', async () => {
    const run = vi.fn(async () => { throw Object.assign(new Error('spawn powershell ENOENT'), { code: 'ENOENT' }); });
    expect(await readWindowsProcessTable(run)).toBeNull();
  });

  it('returns null when the call times out or is killed', async () => {
    const run = vi.fn(async () => { throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null }); });
    expect(await readWindowsProcessTable(run)).toBeNull();
  });

  it('returns null when the output does not parse', async () => {
    expect(await readWindowsProcessTable(vi.fn(async () => ({ stdout: 'Access denied\n' })))).toBeNull();
  });
});

describe('readWindowsProcessRecords', () => {
  it('gives the parent link of each process whose link is trusted, and none for a row without a start time or an unlisted parent', async () => {
    const records = await readWindowsProcessRecords(vi.fn(async () => ({ stdout: TABLE_TEXT })));
    expect(records.get(4243)).toEqual({ ppid: 4242 });
    expect(records.has(4300)).toBe(false);
    expect(records.has(5000)).toBe(false);
    expect(records.has(0)).toBe(false);
  });

  it('drops the link of a child that started before its parent, at every level of the tree', async () => {
    const records = await readWindowsProcessRecords(vi.fn(async () => ({ stdout: ORPHAN_TABLE_TEXT })));
    expect(records.has(5000)).toBe(false);
    // Its own link holds (5001 started after the PID 5000 it names); the tree is cut at 5000, which has no record.
    expect(records.get(5001)).toEqual({ ppid: 5000 });
    expect(records.has(4244)).toBe(false);
    expect(records.get(4243)).toEqual({ ppid: 4242 });
    expect(records.get(4245)).toEqual({ ppid: 4243 });
  });

  it('is empty, so nothing is found and nothing is signalled, when the table cannot be read', async () => {
    const records = await readWindowsProcessRecords(vi.fn(async () => { throw new Error('timed out'); }));
    expect(records.size).toBe(0);
  });
});

describe('windowsChildrenOf', () => {
  it('lists the direct children of a process with their start ticks, and leaves out a child whose start time is unknown', () => {
    const table = parseWindowsProcessTable(TABLE_TEXT)!;
    expect(windowsChildrenOf(table, 4242)).toEqual([{ pid: 4243, startTicks: '1795000000456' }]);
  });

  it('orders the children by PID', () => {
    const table = parseWindowsProcessTable('4242 100 1000\n4250 4242 2000\n4243 4242 1500\n')!;
    expect(windowsChildrenOf(table, 4242).map((child) => child.pid)).toEqual([4243, 4250]);
  });

  it('never counts a process as its own child, and finds nothing for a parent that is not a usable PID', () => {
    const table = parseWindowsProcessTable('4242 4242 1\n4243 4242 2\n')!;
    expect(windowsChildrenOf(table, 4242).map((child) => child.pid)).toEqual([4243]);
    expect(windowsChildrenOf(table, 0)).toEqual([]);
    expect(windowsChildrenOf(table, Number.NaN)).toEqual([]);
  });

  it('compares start times as numbers, not as text: a child with more digits is newer', () => {
    const table = parseWindowsProcessTable('4242 100 999\n4243 4242 10000\n')!;
    expect(windowsChildrenOf(table, 4242)).toEqual([{ pid: 4243, startTicks: '10000' }]);
  });

  it('drops an orphan older than its parent, and a child that started before its parent at a lower level', () => {
    const table = parseWindowsProcessTable(ORPHAN_TABLE_TEXT)!;
    expect(windowsChildrenOf(table, 4242).map((child) => child.pid)).toEqual([4243]);
    expect(windowsChildrenOf(table, 4243).map((child) => child.pid)).toEqual([4245]);
  });
});

describe('readWindowsProcessTableSync', () => {
  it('parses the output of the synchronous call, and is null when the call throws', () => {
    expect(readWindowsProcessTableSync(vi.fn(() => TABLE_TEXT))?.get(4243)?.startTicks).toBe('1795000000456');
    expect(readWindowsProcessTableSync(vi.fn(() => { throw new Error('boom'); }))).toBeNull();
  });
});

describe.runIf(process.platform === 'win32')('the real Win32_Process table on native Windows', () => {
  it('lists this process and its child, and the start identity of this process is the one team-owner-epoch reads', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const table = await readWindowsProcessTable();
      expect(table, 'the real call must parse').not.toBeNull();
      const self = table!.get(process.pid);
      expect(self?.startTicks, 'this process has a start time').toMatch(/^\d+$/);
      expect(`win32:${self!.startTicks}`).toBe(currentStrictProcessStartIdentity(process.pid));
      expect(child.pid).toBeTypeOf('number');
      expect(table!.get(child.pid!)?.ppid).toBe(process.pid);
      expect(windowsChildrenOf(table!, process.pid).map((entry) => entry.pid)).toContain(child.pid);
    } finally {
      child.kill();
    }
  });
});
