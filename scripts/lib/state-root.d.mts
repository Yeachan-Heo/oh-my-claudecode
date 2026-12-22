/** Types of state-root.mjs (the TypeScript sources import the state root resolvers). */

/** The absolute .omc root of a directory, honoring OMC_STATE_DIR. */
export function resolveOmcStateRoot(directory: string): Promise<string>;

/** The project root that holds the .omc of a directory (workspace root, or git top), or null outside both. */
export function projectRootOf(directory: string): string | null;

/** The state file paths of a hook for one session: the file it reads, the file it writes, and the legacy file. */
export function resolveSessionStatePathsForHook(
  directory: string,
  stateName: string,
  sessionId?: string,
  options?: { fileName?: string },
): Promise<{ readPath: string; writePath: string; sessionScopedPath: string | null; legacyPath: string }>;
