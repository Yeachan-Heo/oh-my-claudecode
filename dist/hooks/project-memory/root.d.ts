/**
 * Project memory root resolution shared by the session hook, the MCP tools,
 * the wiki and the CLI, so that they address the same memory file.
 */
/**
 * Return the project root whose memory file a caller should use for `cwd`.
 *
 * Git repositories and workspaces keep the path the caller already resolved.
 * Other directories use the nearest project marker, or `cwd` when none exists.
 */
export declare function resolveProjectMemoryRoot(cwd: string): string;
