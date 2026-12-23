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

// Pid 4242 is the pane root; 4243 its child with a start time; 4300 a child whose start time was not reported; 5000 an
// unrelated process.
const TABLE_TEXT = '4 0\n4242 100 1795000000123\n4243 4242 1795000000456\n4300 4242\n5000 1 1795000000999\n';

describe('parseWindowsProcessTable', () => {
  it('reads the parent PID and the start ticks of each row, and no ticks when the row has none', () => {
    const table = parseWindowsProcessTable(TABLE_TEXT);
    expect(table?.get(4243)).toEqual({ ppid: 4242, startTicks: '1795000000456' });
    expect(table?.get(4300)).toEqual({ ppid: 4242, startTicks: null });
    expect(table?.get(4)).toEqual({ ppid: 0, startTicks: null });
  });

  it('ignores blank lines and CRLF line endings', () => {
    const table = parseWindowsProcessTable('\r\n4242 100 7\r\n\r\n4243 4242 8\r\n');
    expect([...table!.keys()]).toEqual([4242, 4243]);
  });

  it('returns null, never a partial table, for a garbled line, a bad PID, or no process at all', () => {
    expect(parseWindowsProcessTable('4242 100 7\nnot a row\n')).toBeNull();
    expect(parseWindowsProcessTable('0 4\n')).toBeNull();
    expect(parseWindowsProcessTable('')).toBeNull();
    expect(parseWindowsProcessTable('\n\n')).toBeNull();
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
  it('gives the parent link of every process in the table', async () => {
    const records = await readWindowsProcessRecords(vi.fn(async () => ({ stdout: TABLE_TEXT })));
    expect(records.get(4243)).toEqual({ ppid: 4242 });
    expect(records.get(5000)).toEqual({ ppid: 1 });
  });

  it('is empty, so nothing is found and nothing is signalled, when the table cannot be read', async () => {
    const records = await readWindowsProcessRecords(vi.fn(async () => { throw new Error('timed out'); }));
    expect(records.size).toBe(0);
  });
});

describe('windowsChildrenOf', () => {
  it('lists the direct children of a process ordered by PID, with their start ticks', () => {
    const table = parseWindowsProcessTable(TABLE_TEXT)!;
    expect(windowsChildrenOf(table, 4242)).toEqual([
      { pid: 4243, startTicks: '1795000000456' },
      { pid: 4300, startTicks: null },
    ]);
  });

  it('never counts a process as its own child, and finds nothing for a parent that is not a usable PID', () => {
    const table = parseWindowsProcessTable('4242 4242 1\n4243 4242 2\n')!;
    expect(windowsChildrenOf(table, 4242).map((child) => child.pid)).toEqual([4243]);
    expect(windowsChildrenOf(table, 0)).toEqual([]);
    expect(windowsChildrenOf(table, Number.NaN)).toEqual([]);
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
