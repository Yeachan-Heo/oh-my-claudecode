/**
 * Reads from GitHub through the `gh` CLI. Every call goes through a GhRunner, so tests replace gh without touching PATH.
 */
import type { PrCheck, PrFacts } from './transitions.js';
export interface GhResult {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
}
export type GhRunner = (args: string[], options?: {
    cwd?: string;
}) => Promise<GhResult>;
export interface PrRef {
    readonly url: string;
    readonly host: string;
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
}
/** Runs `gh` with the current environment. A failure to start gh (not on PATH) rejects; an exit code resolves. */
export declare const runGh: GhRunner;
/**
 * `gh pr checks --json` exits 0 even when checks fail (judge by bucket), 8 while checks run, and 1 with
 * "no checks reported" when there are none. Any other exit is an error.
 */
export declare function parseChecksResult(code: number, stdout: string, stderr: string): PrCheck[];
/** Owner, repo and number of a pull request URL; undefined for anything else. */
export declare function parsePrUrl(url: string): PrRef | undefined;
/** A PR URL, or a bare number resolved with `gh pr view <n>` in `cwd`. */
export declare function resolvePrRef(ref: string, runner: GhRunner, cwd: string): Promise<PrRef>;
/** One read of a PR: `gh pr view` fields plus `gh pr checks`. */
export declare function fetchPrFacts(url: string, runner: GhRunner, cwd: string): Promise<PrFacts>;
