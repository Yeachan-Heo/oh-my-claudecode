/** Types of state-root.mjs (the TypeScript sources import the state root resolvers). */

/** The paths of a session-scoped state file, as resolved for a hook. */
export interface SessionStatePaths {
  readPath: string;
  writePath: string;
  sessionScopedPath: string | null;
  legacyPath: string;
}

export interface SessionStatePathOptions {
  fileName?: string;
  omcRoot?: string;
  hashInvalidSessionId?: boolean;
}

/** The absolute path of the .omc root of a worktree directory, respecting OMC_STATE_DIR. */
export function resolveOmcStateRoot(directory: string, inlineOnly?: boolean): Promise<string>;

/** The project identifier of a working tree: the name of its centralized OMC state directory. */
export function projectIdentifierOf(directory: string, env?: Record<string, string | undefined>): Promise<string>;

/** The workspace root above a directory (the directory holding .omc-workspace), stopping at the home directory, or null. */
export function findWorkspaceRoot(directory: string, env?: Record<string, string | undefined>): string | null;

/** The project root that holds the .omc of a directory (workspace root, or git top), or null outside both. */
export function projectRootOf(directory: string): string | null;

/** The .omc root a hook writes to for a project directory: the resolved state root in git or a workspace, else <directory>/.omc, or with OMC_STATE_DIR a folder for this project under it. */
export function projectOmcRoot(directory: string): Promise<string>;

/** Whether a workspace root is a safe place for the state: not home, a filesystem root, a temp or system directory, nor under a sensitive name. */
export function isSafeWorkspaceRoot(workspaceRoot: string): boolean;

/** The git top level of a directory as getGitTopLevel reports it, or null outside a repository and when git cannot say. */
export function gitTopOf(directory: string): string | null;

/** The session anchor of a directory: the git top level under OMC_STATE_DIR, else the worktree root (the outermost superproject of a submodule). */
export function sessionAnchorOf(directory: string): string;

/** The URL of the built worktree-paths module, or an empty string when there is none. */
export function builtWorktreePathsUrl(): string;

/** The session-scoped and legacy paths of a state file for a worktree directory. */
export function resolveSessionStatePathsForHook(
  directory: string,
  stateName: string,
  sessionId?: string,
  options?: SessionStatePathOptions,
): Promise<SessionStatePaths>;
