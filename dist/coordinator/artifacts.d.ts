/**
 * Artifacts a session wrote: files under `artifacts` and `plans` of the OMC root of the session's worktree. The directory
 * is the one the session last reported (its events carry `cwd`), else the one it was started in, because a background
 * session may move into a worktree before it edits.
 */
export declare const ARTIFACT_DIRECTORIES: readonly ["artifacts", "plans"];
/**
 * OMC root (the directory holding artifacts and plans) of a session that runs in `dir`. In a repository it is the OMC root of
 * the worktree. Outside one it is the root getOmcRoot gives when OMC_STATE_DIR or a workspace marker applies, where the session
 * keeps its state; otherwise the directory is its own root, so another checkout's artifacts are never read in its place.
 */
export declare function omcRootOf(dir: string): string;
/**
 * Resolves a path under artifacts or plans of the OMC root (for delegate_execute too), or refuses it (path_not_allowed,
 * file_not_found). The real file must lie under the real directory the first segment names, and that directory under the real root.
 */
export declare function resolveArtifactFile(root: string, path: string): string;
export declare function readArtifacts(session: string, path: string | undefined): Record<string, unknown>;
export declare function reportStatus(session: string, note: unknown): Record<string, unknown>;
