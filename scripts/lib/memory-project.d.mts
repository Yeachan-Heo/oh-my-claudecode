/**
 * The memory project of a directory (see memory-project.mjs). A refused project has no identity: callers write nothing there.
 */
export type MemoryProject =
  | { state: 'project'; root: string; identity: string }
  | { state: 'folder'; root: string; identity: '.' }
  | { state: 'refused'; reason: string; transient: boolean };

/**
 * The memory project of a directory. `workspaceRoot` is the safe workspace root of the caller, or null. `transient` tells whether
 * a refusal caused by git may pass when git answers again.
 */
export function memoryProjectOf(directory: string, workspaceRoot: string | null): MemoryProject;

/** The common git directory of the checkout at `directory`, absolute, or null when git cannot say. */
export function gitCommonDirOf(directory: string): string | null;

/** True for the home directory and for a filesystem root. */
export function isHomeOrFilesystemRoot(path: string): boolean;
