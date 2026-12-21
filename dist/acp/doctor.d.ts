import type { AcpAgentSpec } from './config.js';
/** A record not updated for this long, whose owner process is gone, is an orphan. */
export declare const REAP_AGE_MS: number;
/**
 * First line of `<adapter> --version`, or the reason it failed. The probe gets an empty stdin, runs in its own process
 * group, and that group is stopped after PROBE_TIMEOUT_MS.
 */
export declare function probeAdapter(spec: AcpAgentSpec): Promise<string>;
export interface ReapResult {
    /** Ids of the records closed. */
    reaped: string[];
    /** Records closed whose adapter is still running, but cannot be identified (no start time was saved): the pid is kept in the record. */
    unstopped: Array<{
        id: string;
        pid: number;
    }>;
}
/**
 * Stops the adapters of orphaned records: status running, the turn's owner process gone, and not updated for
 * REAP_AGE_MS. The record is closed. An adapter that is still running but has no saved start time cannot be told from a reused pid,
 * so it is not signalled: its pid stays in the record and the result names it.
 */
export declare function reapOrphans(cwd: string, now?: number): Promise<ReapResult>;
