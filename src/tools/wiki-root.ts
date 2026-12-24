/**
 * Wiki root of a tool call. Kept apart from wiki-tools.ts so the tool modules that extend the wiki surface
 * (wiki-claims-tools.ts) can use it without importing wiki-tools.ts.
 */

import {
  resolveWorkingDirectoryOrLinkedWorktree,
  ForeignWorkingDirectoryError,
  getCanonicalWorkingDirectoryRoots,
  type WorkingDirectoryResolution,
} from '../lib/worktree-paths.js';

/**
 * Resolve the wiki root for a tool call, rejecting foreign-repository
 * workingDirectory values visibly (#3858). The rejection reaches the MCP
 * caller as isError. Canonical provided/trusted roots stay internal; the
 * error message uses the caller-supplied label and a basename-only trusted
 * root so host paths the caller did not supply are not disclosed.
 */
export function resolveWikiRoot(
  workingDirectory: string | undefined,
): { ok: true; root: string } | { ok: false; error: ForeignWorkingDirectoryError } {
  const resolution: WorkingDirectoryResolution = resolveWorkingDirectoryOrLinkedWorktree(workingDirectory);
  if (resolution.status === 'foreign_repository') {
    const roots = getCanonicalWorkingDirectoryRoots(resolution);
    return {
      ok: false,
      error: new ForeignWorkingDirectoryError(
        roots.providedRoot,
        roots.trustedRoot,
        resolution.callerLabel,
      ),
    };
  }
  return { ok: true, root: resolution.root };
}
