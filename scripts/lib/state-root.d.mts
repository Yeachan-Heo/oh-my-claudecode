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

/** The project root that holds the .omc of a directory (workspace root, or git top), or null outside both. */
export function projectRootOf(directory: string): string | null;

/** The .omc directory of the memory location of a directory (OMC_MEMORY=1), or null when that location is refused. */
export function memoryOmcRoot(directory: string): Promise<string | null>;

/** The project root of the memory of a directory (OMC_MEMORY=1), or null when that location is refused. */
export function memoryProjectRootOf(directory: string): string | null;

/** The session-scoped and legacy paths of a state file for a worktree directory. */
export function resolveSessionStatePathsForHook(
  directory: string,
  stateName: string,
  sessionId?: string,
  options?: SessionStatePathOptions,
): Promise<SessionStatePaths>;
