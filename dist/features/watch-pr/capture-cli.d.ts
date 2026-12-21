#!/usr/bin/env node
import { type GhTarget } from './github-reader.js';
import { type WatchObservation } from './snapshots.js';
export interface CaptureCliOptions {
    readonly targets: readonly GhTarget[];
    readonly mode: WatchObservation['mode'];
    readonly timeoutSeconds?: number;
}
/** Strict argv boundary. Repeated --pr flags define the explicit stack order. */
export declare function parseCaptureArgs(args: readonly string[]): CaptureCliOptions;
export declare function runCaptureCli(args: readonly string[], env?: NodeJS.ProcessEnv, now?: () => number, signal?: AbortSignal): Promise<number>;
