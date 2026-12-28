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
/**
 * Project memory root for a hook payload or CLI directory that may be a subdirectory of a repository or workspace.
 * Anchors to the repository/worktree root first, as the session state paths do, so a hook and the memory tools
 * address the same files.
 */
export declare function resolveAnchoredProjectMemoryRoot(cwd: string): string;
/**
 * Root of the memory utility data (observations, their projection and the effects recall reads): the git top level of
 * `cwd`, the directory that resolveWikiRoot gives memory_feedback and wiki_query. Outside git it is
 * resolveProjectMemoryRoot(cwd). The recall state and the project memory stay at resolveProjectMemoryRoot(cwd).
 */
export declare function resolveMemoryUtilityRoot(cwd: string): string;
/**
 * The root `omc memory report` reads: the git top level of `cwd`, the root the session hook uses, else what
 * resolveProjectMemoryRoot gives. A report run from a subdirectory of a repository reads the repository's memory.
 */
export declare function resolveReportRoot(cwd: string): string;
/**
 * The project memory root of a tool call's workingDirectory: the one project_memory_* writes to, and the one the write
 * guard reads notes and directives from. validateWorkingDirectory maps a linked worktree given here to the session's
 * worktree root, so the notes of every worktree of the session are stored in one place. Wiki pages resolve through
 * resolveWikiRoot instead, which keeps a linked worktree itself.
 */
export declare function memoryRootOf(workingDirectory?: string): string;
