/**
 * The path of scripts/auto-memory.mjs in the nearest directory above `fromDir` (inclusive) that has it, or null.
 * `exists` is the file check; the default is the file system.
 */
export declare function resolveAutoMemoryScript(fromDir: string, exists?: (path: string) => boolean): string | null;
/**
 * Runs one auto-memory command in the current directory and returns its exit code. The script decides whether the switch is on
 * for the project (its consent, or OMC_AUTO_MEMORY=1) and refuses a rebuild with exit code 2 while it is off.
 */
export declare function runAutoMemoryCommand(args: string[]): number;
