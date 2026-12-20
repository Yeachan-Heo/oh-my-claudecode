/** Types of repo-map-start.mjs (the TypeScript tests import it). */

export interface RepoMapStartBlock {
  /** The complete `<repo-map>` block. */
  full: string;
}

/** The cache file of a folder under the state root. */
export function repoMapCachePath(stateRoot: string, directory: string): string;

/** The `<repo-map>` block of a folder from its cache, or null when the cache holds no definition for it. */
export function repoMapStartBlock(
  directory: string,
  stateRoot: string,
  options?: { budgetTokens?: number },
): RepoMapStartBlock | null;

export interface SpawnedChild {
  on(event: 'error', listener: () => void): unknown;
  unref(): void;
}

export interface RefreshOptions {
  /** The OMC state root: the refresh lock sits next to the cache file. */
  stateRoot: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: (command: string, args: string[], options: Record<string, unknown>) => SpawnedChild;
}

/**
 * Starts one detached child that refreshes the cache of the folder. False inside a background child, when the plugin root
 * lacks zod or @ast-grep/napi, and while another refresh of the folder holds the lock.
 */
/** True when the plugin root resolves zod and @ast-grep/napi, the packages the refresh child needs. */
export function packagesResolve(runtimeBase: string): boolean;

export function refreshRepoMapInBackground(directory: string, runtimeBase: string, options: RefreshOptions): boolean;
