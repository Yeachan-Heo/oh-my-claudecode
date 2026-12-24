/**
 * Per-command memory of `omc ralph verify` results, opt-in via OMC_RALPH_VERIFY_REUSE=1.
 *
 * An entry is reusable only while the working tree is the one it was produced on: the same
 * HEAD and the same tree digest (see lib/tree-binding). The file sits beside the session
 * baseline, so it lives under the same state root as the other ralph state.
 */
import type { TreeBinding } from '../../lib/tree-binding.js';
import type { CommandBaseline } from './feedback-baseline.js';
export declare const VERIFY_CACHE_FILENAME = "ralph-verify-cache.json";
export interface CachedFeedbackResult {
    head: string;
    dirtyHash: string;
    result: CommandBaseline;
    ts: string;
}
export type VerifyCache = Record<string, CachedFeedbackResult>;
/** The cache path for a session whose baseline file is at `baselineFile`. */
export declare function verifyCachePath(baselineFile: string): string;
/** A missing or unreadable cache is an empty cache: every command then runs. */
export declare function readVerifyCache(path: string): VerifyCache;
/** The stored result for `command`, when it was produced on exactly this HEAD and tree. */
export declare function cachedResultFor(cache: VerifyCache, command: string, binding: TreeBinding): CommandBaseline | null;
/** A timed-out or unrunnable result says nothing about the tree, so it is never remembered. */
export declare function isRememberable(result: CommandBaseline): boolean;
/** Returns false when the cache could not be written; the gate result stands either way. */
export declare function writeVerifyCache(path: string, cache: VerifyCache): boolean;
