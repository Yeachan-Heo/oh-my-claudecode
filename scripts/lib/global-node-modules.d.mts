/** The global node_modules a process puts on its module search path for @ast-grep/napi (scripts/lib/global-node-modules.mjs). */

/**
 * '' when npm has no global root; null when npm did not answer within the time. The answer is kept for the process.
 * The time is timeoutMs, never more than capMs (1 s unless a caller passes a larger cap).
 */
export function npmGlobalRoot(timeoutMs?: number, capMs?: number): string | null;

export function nodeInstallGlobalRoots(options?: {
  execPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}): string[];

export function hasAstGrepNapi(root: string): boolean;

/** The roots the last search that found no @ast-grep/napi looked in, and what npm answered; '' when the last search found one. */
export function globalSearchNote(): string;

/** Puts the global root that holds @ast-grep/napi on NODE_PATH and reloads the search paths; returns that root, or null when nothing changed. */
export function addGlobalNodeModulesToPath(options?: {
  timeoutMs?: number;
  resolvable?: () => boolean;
  candidates?: string[];
  npmRoot?: (timeoutMs: number) => string | null;
  memoryFile?: string;
}): string | null;
