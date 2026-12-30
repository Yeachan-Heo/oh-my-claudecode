import { type WatchIdentity, type WatchNonEmpty, type WatchObservation, type WatchSnapshot } from './snapshots.js';
export interface GhCommandResult {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
    /** Set when the executor stopped the child instead of letting it exit. */
    readonly stop?: 'timeout' | 'cancelled' | 'output-limit';
}
/** Narrow transport seam: argv only, no shell. Tests inject fixtures here. */
export type GhExecutor = (argv: readonly string[], signal?: AbortSignal) => Promise<GhCommandResult>;
export interface GhProcessLimits {
    readonly ghBinary?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly killGraceMs?: number;
    readonly signal?: AbortSignal;
}
/** The real transport: `gh` as a child process, no shell, bounded time and output. */
export declare function createGhProcessExecutor(limits?: GhProcessLimits): GhExecutor;
export interface GhWatchReaderOptions extends GhProcessLimits {
    /** Defaults to the real `gh` process executor. */
    readonly executor?: GhExecutor;
    /**
     * Evidence that branch protection or rulesets require an approval. Default
     * true: an unproven requirement is treated as required, never inferred from
     * an empty reviewDecision.
     */
    readonly reviewRequired?: boolean;
}
export interface GhTarget {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
}
export interface GhWatchReader {
    (targets: WatchNonEmpty<WatchIdentity>): Promise<WatchNonEmpty<WatchSnapshot>>;
}
/** Injected-reader adapter: validates identity drift, keeps a changed head legitimate. */
export declare function createGhWatchReader(options?: GhWatchReaderOptions): GhWatchReader;
export interface CaptureOptions {
    readonly targets: readonly GhTarget[];
    readonly mode: WatchObservation['mode'];
    readonly now: () => number;
    readonly executor: GhExecutor;
    readonly reviewRequired?: boolean;
    readonly sequence?: number;
    readonly signal?: AbortSignal;
}
/** One complete ordered observation of the explicit targets. Returns nothing on any read failure. */
export declare function captureGithubObservation(options: CaptureOptions): Promise<WatchObservation>;
