/** Types of stop-primary.mjs (the TypeScript sources import it). */

export const STOP_PRIMARY_ENV: string;
export const STOP_DISPATCH_CHILD_ENV: string;

/** Priority of the Stop sources, highest first. */
export const PRIMARY_ORDER: readonly string[];

export function isStopPrimaryEnabled(env?: Record<string, string | undefined>): boolean;

/** Prints continue and returns true when the hook yields to a dispatcher above it; false otherwise. */
export function yieldToDispatcher(env?: Record<string, string | undefined>): boolean;

/** The deferred line for the sources that lost the choice, cut to 200 bytes without splitting a character. */
export function deferredLine(sources: string[]): string;

/** The answer of one Stop source: its status and the parsed JSON of its output, or null. */
export interface StopSourceResult {
  source: string;
  status: string;
  output: Record<string, unknown> | null;
}

/** Combines the answers of the Stop sources into the one output the host receives. */
export function combineStopOutputs(results: StopSourceResult[]): Record<string, unknown>;
