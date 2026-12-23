/** The repo map block of the SessionStart context and its background refresh (scripts/lib/repo-map-start.mjs). */
export function repoMapCachePath(stateRoot: string, directory: string): string;

export function repoMapStartBlock(
  directory: string,
  stateRoot: string,
  options?: { budgetTokens?: number },
): { full: string } | null;

/** Cuts a block to at most maxChars, at whole lines, keeping the closing tag; null when no definition line is left. */
export function cutRepoMapBlock(full: string, maxChars: number): string | null;

/** True for a folder the automatic refresh may map: inside a git repository, never the home folder or a filesystem root. */
export function refreshableFolder(directory: string): boolean;

/** The global npm root: '' when npm has none, null when npm did not answer in time. The lookup waits at most timeoutMs. */
export function npmGlobalRoot(timeoutMs?: number): string | null;

/** True when @ast-grep/napi resolves; null while the global npm root is unknown. */
export function astGrepResolves(
  runtimeBase: string,
  options?: { env?: NodeJS.ProcessEnv; globalRoot?: () => string | null },
): boolean | null;

export function refreshRepoMapInBackground(
  directory: string,
  runtimeBase: string,
  options?: {
    stateRoot: string;
    env?: NodeJS.ProcessEnv;
    spawnFn?: (...args: never[]) => unknown;
    globalRoot?: () => string | null;
  },
): boolean;
