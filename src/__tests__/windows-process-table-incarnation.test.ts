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
  it('checks the row CreationDate against the process start time with microsecond precision before reporting ticks', async () => {
    const run = vi.fn(async (_file: string, _args: string[], _options: unknown) => ({
      stdout: '4242|100|1000|pwsh.exe|pwsh\n',
    }));
    await readWindowsProcessTable(run);
    const script = (run.mock.calls[0] as unknown as [string, string[], unknown])[1][3];
    // A later lookup can see a replacement process at the row's PID. Its StartTime is only the row's identity when it
    // matches Win32_Process.CreationDate, whose CIM datetime has microsecond precision (1 us = 10 of StartTime's ticks).
    expect(script).toContain('.CreationDate');
    expect(script).toMatch(/\[Math\]::Abs\(\$start - \$created\) -lt 10/);
  });

  it('uses the same identity check in the synchronous table read', () => {
    let script = '';
    const run = vi.fn((_file: string, args: string[]) => {
      script = args[3];
      return '4242|100|1000|pwsh.exe|pwsh\n';
    });
    readWindowsProcessTableSync(run);
    expect(script).toContain('.CreationDate');
    expect(script).toMatch(/\[Math\]::Abs\(\$start - \$created\) -lt 10/);
  });

  it('treats a row whose ticks could not be verified as having no start time, never as a trusted child', async () => {
    // This is what the script prints for a row whose PID no longer names the CIM row's process: empty ticks.
    const table = parseWindowsProcessTable([
      '1|0|1|System|',
      '4242|1|1000|pwsh.exe|pwsh',
      '4243|4242||node.exe|node',
      '4244|4243|3000|node.exe|node',
      '',
    ].join('\n'));
    expect(table?.get(4243)?.startTicks).toBeNull();
    expect(windowsChildrenOf(table!, 4242)).toEqual([]);
    expect(knownChildrenOf(table!, 4242)).toBeNull();
    expect(knownChildrenOf(table!, 4243)).toBeNull();

    const records = await readWindowsProcessRecords(vi.fn(async () => ({
      stdout: '1|0|1|System|\n4242|1|1000|pwsh.exe|pwsh\n4243|4242||node.exe|node\n',
    })));
    expect(records.has(4243)).toBe(false);
  });
});
