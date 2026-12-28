/**
 * Types for scripts/lib/council/runner.mjs.
 */

export interface DispatchOptions {
  provider: string;
  prompt: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface DispatchResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  ms: number;
  /** Cost in USD the claude result states; absent for other providers and for output without it. */
  costUsd?: number;
}

export function dispatch(options: DispatchOptions): Promise<DispatchResult>;
export function maskDiff(diff: string): string;
export function diffSources(diff: string | null): Array<{ name: string; text: string; doc: boolean }>;
export function claudeOutputOf(stdout: string): { stdout: string; ok: boolean; costUsd: number | undefined };
