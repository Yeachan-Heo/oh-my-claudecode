// Types of lib/memory-refresh.mjs for the TypeScript tests. Only the exports they use are declared.

/** The child process of a refresh: the pid, and the calls the launcher makes on it. */
export interface MemoryRefreshChild {
  pid?: number;
  on(event: string, listener: () => void): unknown;
  unref(): unknown;
}

/** The part of the recall bridge the refresh child calls (src/hooks/memory-recall/bridge.ts). */
export interface MemoryRefreshBridge {
  refreshMemoryIndex(root: string | null, directory?: string): Promise<void>;
  anchoredMemoryRoot(cwd: string): string | null;
}

export const MEMORY_REFRESH_FLAG: string;

/** Starts the refresh of the memory index of the project of `directory` in a detached child; returns whether a child started. */
export function requestMemoryRefresh(
  directory: string,
  env?: Record<string, string | undefined>,
  options?: {
    lockPath: string;
    script: string;
    execPath?: string;
    spawn?: (command: string, args: readonly string[], options: object) => MemoryRefreshChild;
  },
): boolean;

/** The body of the refresh child: rebuilds the index of the project of `directory`, then releases the lock. Nothing is rebuilt when the bridge is null or its root is null. */
export function runMemoryRefresh(input: {
  directory: string;
  lockPath: string;
  bridge: MemoryRefreshBridge | null;
}): Promise<void>;
