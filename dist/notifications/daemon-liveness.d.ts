/**
 * Tells a busy reply listener from a stalled one (`omc channel status --probe`, OMC_CHANNELS_OPS=1).
 * A daemon whose last poll is more than STALE_POLL_INTERVALS poll intervals old is busy while its CPU time
 * still grows, for up to MAX_EXTENSIONS extra intervals (each logged), and stalled once the CPU time has been flat
 * for STALL_FLAT_INTERVALS intervals in a row (one flat interval is normal while a request waits on the network).
 * Nothing is signalled or killed.
 */
import type { ProcessSample } from "../features/proc-sample.js";
export declare const STALE_POLL_INTERVALS = 3;
export declare const MAX_EXTENSIONS = 6;
export declare const STALL_FLAT_INTERVALS = 3;
export interface LivenessEvidence {
    pid: number;
    state: string | null;
    wchan: string | null;
    cpuDelta: number;
    rssKb: number | null;
    lastPollAgeMs: number;
}
export type LivenessResult = {
    verdict: "stopped";
} | {
    verdict: "unavailable";
} | {
    verdict: "ok";
    extensions: number;
} | {
    verdict: "busy";
    extensions: number;
    evidence: LivenessEvidence;
} | {
    verdict: "stalled";
    evidence: LivenessEvidence;
};
export interface LivenessDeps {
    readDaemon(): {
        pid: number | null;
        lastPollAt: string | null;
    };
    sample(pid: number): ProcessSample | null;
    sleep(ms: number): Promise<void>;
    now(): number;
    log(message: string): void;
    /** False when this host has no way to sample a process (for example no `ps`); the probe then says so instead of judging. */
    available?(): boolean;
}
export declare function probeLiveness(deps: LivenessDeps, intervalMs: number): Promise<LivenessResult>;
