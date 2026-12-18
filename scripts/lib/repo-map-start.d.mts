/** Types of repo-map-start.mjs (the TypeScript tests import it). */

export interface RepoMapStartBlock {
  /** The complete `<repo-map>` block. */
  full: string;
}

export function repoMapStartEnabled(env?: NodeJS.ProcessEnv): boolean;

/** OMC_REPO_MAP_START_TOKENS: the map budget in tokens (default 1024, at most 4096). */
export function repoMapStartTokens(env?: NodeJS.ProcessEnv): number;

/** Characters the switch adds to the SessionStart budget; zero with the switch off. */
export function repoMapStartBudgetChars(env?: NodeJS.ProcessEnv): number;

/** The cache file of a folder under the state root. */
export function repoMapCachePath(stateRoot: string, directory: string): string;

/** The `<repo-map>` block of a folder from its cache, or null when the cache holds no definition for it. */
export function repoMapStartBlock(
  directory: string,
  stateRoot: string,
  options?: { budgetTokens?: number },
): RepoMapStartBlock | null;

export interface SpawnedChild {
  unref(): void;
}

export interface RefreshOptions {
  env?: NodeJS.ProcessEnv;
  spawnFn?: (command: string, args: string[], options: Record<string, unknown>) => SpawnedChild;
}

/** Starts one detached child that refreshes the cache of the folder. False inside a background child. */
export function refreshRepoMapInBackground(directory: string, runtimeBase: string, options?: RefreshOptions): boolean;
