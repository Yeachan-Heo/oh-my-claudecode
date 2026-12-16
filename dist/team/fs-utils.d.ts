/** Atomic write: write JSON to temp file with permissions, then rename (prevents corruption on crash) */
export declare function atomicWriteJson(filePath: string, data: unknown, mode?: number): void;
/** Create directory with explicit permission mode */
export declare function ensureDirWithMode(dirPath: string, mode?: number): void;
/** Validate that a resolved path is under the expected base directory. Throws if not.
 *  Uses realpathSync to resolve symlinks, preventing symlink-based escapes. */
export declare function validateResolvedPath(resolvedPath: string, expectedBase: string): void;
