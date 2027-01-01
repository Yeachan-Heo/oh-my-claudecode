import { describe, expect, it, vi } from 'vitest';

import {
  knownChildrenOf,
  parseWindowsProcessTable,
  readWindowsProcessRecords,
  readWindowsProcessTable,
  readWindowsProcessTableSync,
  windowsChildrenOf,
} from '../platform/windows-process-table.js';

describe('the Win32_Process table binds each row to its own incarnation', () => {
  // A later lookup can see a replacement process at the row's PID. Its StartTime is only the row's identity when it matches
  // Win32_Process.CreationDate, whose CIM datetime has microsecond precision (1 us = 10 of StartTime's ticks).
  const rows = ['4242|100|1009|1000|pwsh.exe|pwsh', '4243|100|1010|1000|node.exe|node', '4244|100|991|1000|sh.exe|sh', '4245|100|990|1000|git.exe|git', ''].join('\n');
  const expected = ['1009', null, '991', null];

  it('reports start ticks only when they match the row CreationDate with microsecond precision', async () => {
    const run = vi.fn(async (_file: string, _args: string[], _options: unknown) => ({ stdout: rows }));
    const table = await readWindowsProcessTable(run);
    expect((run.mock.calls[0] as unknown as [string, string[], unknown])[1][3]).toContain('.CreationDate');
    expect([4242, 4243, 4244, 4245].map((pid) => table?.get(pid)?.startTicks)).toEqual(expected);
  });

  it('uses the same identity check in the synchronous table read', () => {
    const table = readWindowsProcessTableSync(vi.fn(() => rows));
    expect([4242, 4243, 4244, 4245].map((pid) => table?.get(pid)?.startTicks)).toEqual(expected);
  });

  it('treats a row whose ticks could not be verified as having no start time, never as a trusted child', async () => {
    // This is what the script prints for a row whose PID no longer names the CIM row's process: empty ticks.
    const table = parseWindowsProcessTable([
      '1|0|1|1|System|',
      '4242|1|1000|1000|pwsh.exe|pwsh',
      '4243|4242|||node.exe|node',
      '4244|4243|3000|3000|node.exe|node',
      '',
    ].join('\n'));
    expect(table?.get(4243)?.startTicks).toBeNull();
    expect(windowsChildrenOf(table!, 4242)).toEqual([]);
    expect(knownChildrenOf(table!, 4242)).toBeNull();
    expect(knownChildrenOf(table!, 4243)).toBeNull();

    const records = await readWindowsProcessRecords(vi.fn(async () => ({
      stdout: '1|0|1|1|System|\n4242|1|1000|1000|pwsh.exe|pwsh\n4243|4242|||node.exe|node\n',
    })));
    expect(records.has(4243)).toBe(false);
  });
});
