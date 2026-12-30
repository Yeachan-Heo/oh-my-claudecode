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
export interface WindowsProcessEntry {
    ppid: number;
    /** Start time of the process in .NET ticks (UTC), or null when Windows did not report it. */
    startTicks: string | null;
    /** Executable name as Win32_Process.Name gives it, for example claude.exe. */
    name: string;
    /** Command line with line breaks replaced by spaces; empty when Windows does not report it. */
    commandLine: string;
}
export type WindowsProcessTable = Map<number, WindowsProcessEntry>;
export interface WindowsChild {
    pid: number;
    /** Start time of the child in .NET ticks (UTC); a child is listed only when its start time is known. */
    startTicks: string;
    name: string;
    commandLine: string;
}
export declare const WINDOWS_PROCESS_TABLE_TIMEOUT_MS = 5000;
export declare const WINDOWS_PROCESS_TABLE_MAX_BUFFER_BYTES: number;
type RunOptions = {
    encoding: 'utf8';
    timeout: number;
    maxBuffer: number;
    windowsHide: boolean;
};
export type AsyncRun = (file: string, args: string[], options: RunOptions) => Promise<{
    stdout: string;
}>;
export type SyncRun = (file: string, args: string[], options: RunOptions) => string;
/**
 * Parses the output of the process table script. Null when a line does not have the expected form, a PID is not a safe
 * integer, or no process is listed, so a caller never acts on a partial or garbled table. The row of PID 0 (the System
 * Idle Process, which Windows always lists with itself as parent) is skipped, not taken as a sign of a garbled table.
 */
export declare function parseWindowsProcessTable(stdout: string): WindowsProcessTable | null;
/** Reads the process table now. Null when the call fails, times out or its output does not parse. */
export declare function readWindowsProcessTable(run?: AsyncRun): Promise<WindowsProcessTable | null>;
/** Synchronous variant of `readWindowsProcessTable`, for the pane adapter that reads with `execFileSync`. */
export declare function readWindowsProcessTableSync(run?: SyncRun): WindowsProcessTable | null;
/**
 * The parent link of each process in the table, in the shape the pane process tree reads. A process whose link is not
 * trusted (see isChildRow) has no record, so the pane process tree never reaches it, nor anything below it.
 */
export declare function readWindowsProcessRecords(run?: AsyncRun): Promise<Map<number, {
    ppid: number;
}>>;
/**
 * The direct children of a process in a table, ordered by PID: the rows whose parent link is trusted (see isChildRow).
 * The process itself is never its own child.
 */
export declare function windowsChildrenOf(table: WindowsProcessTable, parentPid: number): WindowsChild[];
/**
 * The direct children of a process, for a decision that must count every child: null when the process is not listed with
 * a start time, or when a row names it as parent and has no start time (that row may be a child that cannot be told apart).
 * Otherwise the trusted children, see windowsChildrenOf.
 */
export declare function knownChildrenOf(table: WindowsProcessTable, parentPid: number): WindowsChild[] | null;
/** Direct children of a process read now, as knownChildrenOf gives them; null when the table cannot be read. */
export declare function readWindowsChildrenSync(parentPid: number, run?: SyncRun): WindowsChild[] | null;
export {};
