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
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { resolveSessionMemoryRoot } from '../hooks/project-memory/root.js';

/** A memory location that OMC_MEMORY=1 refuses. `reason` is the text a command or a tool shows; the message carries it too. */
export class MemoryLocationRefused extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Memory location refused: ${reason}`);
    this.reason = reason;
  }
}

/**
 * Resolve the wiki root for a tool call, rejecting foreign-repository
 * workingDirectory values visibly (#3858). The rejection reaches the MCP
 * caller as isError. Canonical provided/trusted roots stay internal; the
 * error message uses the caller-supplied label and a basename-only trusted
 * root so host paths the caller did not supply are not disclosed.
 *
 * With OMC_MEMORY=1 the root is the memory location of the directory the call runs in (the same root the wiki
 * hooks use), and a location that is refused is returned as an error with its reason.
 */
export function resolveWikiRoot(
  workingDirectory: string | undefined,
): { ok: true; root: string } | { ok: false; error: Error } {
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
  if (!memorySwitch('memory', process.env)) return { ok: true, root: resolution.root };

  const session = resolveSessionMemoryRoot(workingDirectory || process.cwd());
  if (!session.ok) return { ok: false, error: new MemoryLocationRefused(session.reason) };
  return { ok: true, root: session.root };
}

/**
 * The wiki root a memory write is judged and settled against. Without OMC_MEMORY=1, unlike memoryRootOf, a linked worktree
 * keeps its own wiki, so the pages of that worktree are compared; with it both are the session root. A foreign-repository
 * workingDirectory throws the error the wiki tools reply with.
 */
export function guardWikiRoot(workingDirectory: string | undefined): string {
  const resolved = resolveWikiRoot(workingDirectory);
  if (!resolved.ok) throw resolved.error;
  return resolved.root;
}
