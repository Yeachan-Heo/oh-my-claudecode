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
  /** The global npm root used when @ast-grep/napi is not under the plugin root; tests pass a stub. */
  globalRoot?: () => string;
}

/** The global npm root (`npm root -g`), read once per process; '' when npm is not available. */
export function npmGlobalRoot(): string;

/**
 * True when @ast-grep/napi resolves for the refresh bundle: from the plugin root, on NODE_PATH, or in the global npm root.
 */
export function astGrepResolves(runtimeBase: string, options?: { env?: NodeJS.ProcessEnv; globalRoot?: () => string }): boolean;

/**
 * Starts one detached child, the refresh bundle, that refreshes the cache of the folder. False inside a background child, when
 * the bundle is missing from the plugin root, when @ast-grep/napi does not resolve, and while another refresh holds the lock.
 */
export function refreshRepoMapInBackground(directory: string, runtimeBase: string, options: RefreshOptions): boolean;
