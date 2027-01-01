/**
 * The process table of a native Windows host, read through Win32_Process.
 *
 * `ps` does not exist on Windows. The two callers that need the parent of each process read the table here, with one
 * powershell.exe call: the pane process tree of a team shutdown (OMC_TEAM_KILL_PANE_TREE, src/team/tmux-session.ts) and
 * the program that holds a worker pane for the panel quota wait (OMC_PANEL_QUOTA_WAIT, src/features/rate-limit-wait).
 * Each row carries the parent PID, the start time of the process in .NET ticks (the same StartTime that
 * `currentStrictProcessStartIdentity` (src/team/team-owner-epoch.ts) reads, so a start time from this table names the same
 * process as `win32:<ticks>` does elsewhere), the executable name and the command line.
 */

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

export interface WindowsProcessEntry {
  ppid: number;
  /**
   * Start time of the process in .NET ticks (UTC). Null when Windows did not report it, or when it does not agree with the
   * creation time of the row: the PID then belonged to another process at the time of the lookup.
   */
  startTicks: string | null;
  /** Executable name as Win32_Process.Name gives it, for example claude.exe. */
  name: string;
  /** Command line with line breaks replaced by spaces; empty when Windows does not report it. */
  commandLine: string;
}

export type WindowsProcessTable = Map<number, WindowsProcessEntry>;

export interface WindowsChild {
  pid: number;
  /** Start time of the child in .NET ticks (UTC); a child is listed only when its start time is known and confirmed. */
  startTicks: string;
  name: string;
  commandLine: string;
}

export const WINDOWS_PROCESS_TABLE_TIMEOUT_MS = 5000;

// Every row carries the full command line of its process (Win32_Process allows 32 767 characters each), so the output of a
// busy host passes execFile's default 1 MiB. 64 MiB leaves room for hundreds of long command lines; past it the call fails
// and the table reads as unknown.
export const WINDOWS_PROCESS_TABLE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

// One line per process: "<pid>|<parent pid>|<start ticks>|<creation ticks>|<name>|<command line>". The start ticks come from
// the process opened by its PID and are empty when it cannot be opened; the creation ticks come from the Win32_Process row.
// The separator cannot occur in a file name, so the name is the field before the command line, which keeps its own pipes.
const PROCESS_TABLE_SCRIPT = "Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { $t = ''; $k = ''; try { $t = [string][System.Diagnostics.Process]::GetProcessById([int]$_.ProcessId).StartTime.ToUniversalTime().Ticks; $k = [string]$_.CreationDate.ToUniversalTime().Ticks } catch {}; $c = [string]$_.CommandLine -replace '[\\r\\n]+', ' '; '{0}|{1}|{2}|{3}|{4}|{5}' -f $_.ProcessId, $_.ParentProcessId, $t, $k, $_.Name, $c }";

const PROCESS_TABLE_ARGS = ['-NoProfile', '-NonInteractive', '-Command', PROCESS_TABLE_SCRIPT];

// The start time of a process and its Win32_Process creation time are read at different moments, and each is rounded. A gap
// above one second means the PID was reused between the table read and the PID lookup, so the start time is another
// process's and is not trusted. A PID reused within the same second is not told apart by this check.
const START_MATCHES_CREATION_TICKS = BigInt(10_000_000);

type RunOptions = { encoding: 'utf8'; timeout: number; maxBuffer: number; windowsHide: boolean };
export type AsyncRun = (file: string, args: string[], options: RunOptions) => Promise<{ stdout: string }>;
export type SyncRun = (file: string, args: string[], options: RunOptions) => string;

// Looked up at call time: a test that mocks node:child_process without execFile still loads this module.
const execFileAsync: AsyncRun = (file, args, options) =>
  promisify(execFile)(file, args, options) as unknown as Promise<{ stdout: string }>;
const runOptions = (): RunOptions => ({
  encoding: 'utf8',
  timeout: WINDOWS_PROCESS_TABLE_TIMEOUT_MS,
  maxBuffer: WINDOWS_PROCESS_TABLE_MAX_BUFFER_BYTES,
  windowsHide: true,
});

const ROW = /^(\d+)\|(\d+)\|(\d*)\|(\d*)\|([^|]*)\|(.*)$/;

/** The start ticks of a row when its two readings of the process agree, else null. */
function confirmedStartTicks(startTicks: string, creationTicks: string): string | null {
  if (startTicks === '' || creationTicks === '') return null;
  const gap = BigInt(startTicks) - BigInt(creationTicks);
  const distance = gap < BigInt(0) ? -gap : gap;
  return distance <= START_MATCHES_CREATION_TICKS ? startTicks : null;
}

/**
 * Parses the output of the process table script. Null when a line does not have the expected form, a PID is not a safe
 * integer, or no process is listed, so a caller never acts on a partial or garbled table. The row of PID 0 (the System
 * Idle Process, which Windows always lists with itself as parent) is skipped, not taken as a sign of a garbled table.
 */
export function parseWindowsProcessTable(stdout: string): WindowsProcessTable | null {
  const table: WindowsProcessTable = new Map();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    const match = ROW.exec(line);
    if (!match) return null;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid)) return null;
    if (pid === 0) continue;
    table.set(pid, {
      ppid: Number(match[2]),
      startTicks: confirmedStartTicks(match[3], match[4]),
      name: match[5],
      commandLine: match[6],
    });
  }
  return table.size > 0 ? table : null;
}

/**
 * Whether the row of `pid` is a child of the parent its row names. Windows does not re-parent a process when its parent
 * exits, so the parent PID stays on the orphan, and a later process may take that PID. The link counts only when the parent
 * is listed, both start times are known and the child did not start before its parent. Start times are compared as numbers:
 * their digit counts differ. The type predicate narrows the child to a known start time.
 */
function isChildRow(
  table: WindowsProcessTable,
  pid: number,
  child: WindowsProcessEntry,
): child is WindowsProcessEntry & { startTicks: string } {
  if (child.ppid === pid || child.startTicks === null) return false;
  const parent = table.get(child.ppid);
  if (!parent || parent.startTicks === null) return false;
  return BigInt(child.startTicks) >= BigInt(parent.startTicks);
}

/** Reads the process table now. Null when the call fails, times out or its output does not parse. */
export async function readWindowsProcessTable(run: AsyncRun = execFileAsync): Promise<WindowsProcessTable | null> {
  try {
    const { stdout } = await run('powershell', PROCESS_TABLE_ARGS, runOptions());
    return parseWindowsProcessTable(stdout);
  } catch {
    return null;
  }
}

/** Synchronous variant of `readWindowsProcessTable`, for the pane adapter that reads with `execFileSync`. */
export function readWindowsProcessTableSync(run: SyncRun = execFileSync as unknown as SyncRun): WindowsProcessTable | null {
  try {
    return parseWindowsProcessTable(run('powershell', PROCESS_TABLE_ARGS, runOptions()));
  } catch {
    return null;
  }
}

/**
 * The parent link of each process in the table, in the shape the pane process tree reads. A process whose link is not
 * trusted (see isChildRow) has no record, so the pane process tree never reaches it, nor anything below it.
 */
export async function readWindowsProcessRecords(run?: AsyncRun): Promise<Map<number, { ppid: number }>> {
  const records = new Map<number, { ppid: number }>();
  const table = await readWindowsProcessTable(run);
  if (table) {
    for (const [pid, entry] of table) {
      if (isChildRow(table, pid, entry)) records.set(pid, { ppid: entry.ppid });
    }
  }
  return records;
}

/**
 * The direct children of a process in a table, ordered by PID: the rows whose parent link is trusted (see isChildRow).
 * The process itself is never its own child.
 */
export function windowsChildrenOf(table: WindowsProcessTable, parentPid: number): WindowsChild[] {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return [];
  const children: WindowsChild[] = [];
  for (const [pid, entry] of table) {
    if (entry.ppid === parentPid && isChildRow(table, pid, entry)) {
      children.push({ pid, startTicks: entry.startTicks, name: entry.name, commandLine: entry.commandLine });
    }
  }
  return children.sort((a, b) => a.pid - b.pid);
}

/**
 * The direct children of a process, for a decision that must count every child: null when the process is not listed with
 * a start time, or when a row names it as parent and has no start time (that row may be a child that cannot be told apart).
 * Otherwise the trusted children, see windowsChildrenOf.
 */
export function knownChildrenOf(table: WindowsProcessTable, parentPid: number): WindowsChild[] | null {
  const parent = table.get(parentPid);
  if (!parent || parent.startTicks === null) return null;
  for (const [pid, entry] of table) {
    if (entry.ppid === parentPid && pid !== parentPid && entry.startTicks === null) return null;
  }
  return windowsChildrenOf(table, parentPid);
}

/** Direct children of a process read now, as knownChildrenOf gives them; null when the table cannot be read. */
export function readWindowsChildrenSync(parentPid: number, run?: SyncRun): WindowsChild[] | null {
  const table = readWindowsProcessTableSync(run);
  return table === null ? null : knownChildrenOf(table, parentPid);
}
