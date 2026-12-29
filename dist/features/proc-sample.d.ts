/**
 * Reads a process's scheduler state: /proc/<pid>/stat, wchan and status when a proc root is given (Linux),
 * or `ps` otherwise (macOS). Read-only; a process that does not exist gives null.
 */
export interface ProcessSample {
    pid: number;
    /** Scheduler state letter (R, S, D, T, Z, ...), or null when unknown. */
    state: string | null;
    /** Kernel wait channel (Linux only), or null. */
    wchan: string | null;
    /** User plus system CPU time: clock ticks on Linux, hundredths of a second on macOS. Compare samples of one process only. */
    cpuTicks: number;
    rssKb: number | null;
    sampledAt: number;
}
/** `procRoot` is the proc filesystem to read (Linux); pass null to ask `ps` instead. */
export declare function sampleProcess(pid: number, procRoot?: string | null, now?: number): ProcessSample | null;
