export interface SafeRealpathOptions {
    /**
     * Fail closed. The nearest existing ancestor is found with lstat, so a
     * dangling symlink counts as existing and is not skipped. Any filesystem
     * error other than ENOENT throws instead of falling back to the lexical path.
     */
    strict?: boolean;
    /**
     * Resolve with realpathSync.native. On Windows the JS realpath keeps 8.3 short
     * names (GIT~1) as they are, so a path must be resolved natively to see the name it has on disk.
     */
    native?: boolean;
}
/**
 * Resolve a path through symlinks where possible, falling back to resolve for non-existent paths.
 * Walks up the directory tree to the nearest existing ancestor, resolves it via realpathSync,
 * then re-appends all non-existent segments. This handles macOS symlinks like /var -> /private/var
 * consistently regardless of how many intermediate directories are missing.
 */
export declare function safeRealpath(p: string, options?: SafeRealpathOptions): string;
