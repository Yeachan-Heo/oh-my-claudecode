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

/** A path in the local .omc folder of a directory that OMC_STATE_DIR does not move. */
export function localOmcPath(directory: string, ...segments: string[]): string;

/** The absolute path of the .omc root of a worktree directory, respecting OMC_STATE_DIR. */
export function resolveOmcStateRoot(directory: string): Promise<string>;

/** The project identifier of a working tree: the name of its centralized OMC state directory. */
export function projectIdentifierOf(directory: string, env?: Record<string, string | undefined>): Promise<string>;

/** The session-scoped and legacy paths of a state file for a worktree directory. */
export function resolveSessionStatePathsForHook(
  directory: string,
  stateName: string,
  sessionId?: string,
  options?: SessionStatePathOptions,
): Promise<SessionStatePaths>;
