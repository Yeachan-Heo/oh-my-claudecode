/**
 * Read-only evidence about Claude Code session processes, for `omc session stuck`.
 *
 * Linux only: it reads /proc and runs `claude agents --json` and `ss`. Nothing here sends a signal,
 * and every command runs without a shell, from fixed argument lists.
 */
export declare const IDLE_CPU_PERCENT = 1;
export interface SessionRunnerResult {
    status: number | null;
    stdout: string;
}
export type SessionRunner = (cmd: string, args: string[]) => SessionRunnerResult;
/** Real runner: a bounded spawn with no shell. A command that cannot start reports a null status. */
export declare const defaultSessionRunner: SessionRunner;
export interface ListedSession {
    pid: number;
    sessionId?: string;
}
/**
 * The sessions `claude agents --json` lists. It reads the same three output shapes the Jev pool counter reads.
 * An entry without a usable pid cannot be diagnosed, so it is skipped.
 */
export declare function listSessions(runner: SessionRunner): {
    sessions: ListedSession[];
} | {
    error: string;
};
export interface ProcStat {
    state: string;
    ppid: number;
    /** utime + stime, in clock ticks. */
    ticks: number;
    /** starttime, in clock ticks since boot. */
    startTicks: number;
}
export interface ProcSample {
    state: string;
    /** CPU over the interval that ended at this sample, in percent of one core. */
    cpuPercent: number;
    rssKb: number;
}
export interface ChildEvidence {
    pid: number;
    ageSeconds: number;
    /** One entry per argument, as the kernel holds it. Not yet masked. */
    argv: string[];
}
export interface ProcessEvidence {
    pid: number;
    ppid: number;
    /** The command line as the kernel holds it: one entry per argument. Not yet masked. */
    argv: string[];
    samples: [ProcSample, ProcSample];
    children: ChildEvidence[];
    /** Established and other sockets owned by the process; null when the network check did not run or failed. */
    connections: number | null;
    /** The last lines of the session's debug log, masked for secrets; null without a session id or a log file. */
    logTail: string[] | null;
}
export interface CollectOptions {
    procRoot: string;
    runner: SessionRunner;
    sleep: (ms: number) => Promise<void>;
    /** Claude Code's configuration directory, where the debug log lives. Defaults to getClaudeConfigDir(). */
    configDir?: string;
    sessionId?: string;
    sampleMs?: number;
}
/** The fields of /proc/<pid>/stat this diagnosis reads, or null when the process is gone or the line does not parse. */
export declare function readStat(procRoot: string, pid: number): ProcStat | null;
/**
 * Three readings of one process, one interval apart: two CPU deltas, each one a sample. Returns null when the
 * process is gone at any reading. Nothing is signalled.
 */
export declare function collectProcessEvidence(pid: number, options: CollectOptions): Promise<ProcessEvidence | null>;
