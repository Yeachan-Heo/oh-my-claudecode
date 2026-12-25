/** Longer directory names include a hash in place of the original path tail. */
export declare function isTruncatedProjectDirectory(directory: string): boolean;
/**
 * The start of the directory name that a path and every path below it share, before any truncation: a directory below a
 * project starts with the encoded project name followed by `-`. The directory name of a sibling project can start the same way.
 */
export declare function projectDirectoryPrefix(projectPath: string): string;
export declare function encodeProjectPath(projectPath: string): string;
