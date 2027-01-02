/**
 * Project memory root resolution shared by the session hook, the MCP tools,
 * the wiki and the CLI, so that they address the same memory file.
 */

import {
  findWorkspaceRoot,
  ForeignWorkingDirectoryError,
  getCanonicalWorkingDirectoryRoots,
  getGitTopLevel,
  resolveSessionStateAnchor,
  resolveWorkingDirectoryOrLinkedWorktree,
  validateWorkingDirectory,
} from '../../lib/worktree-paths.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { trustedDirectory } from '../../lib/trusted-directory.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { findProjectRoot } from '../rules-injector/finder.js';

/**
 * Return the project root whose memory file a caller should use for `cwd`.
 *
 * Git repositories and workspaces keep the path the caller already resolved.
 * Other directories use the nearest project marker, or `cwd` when none exists.
 */
export function resolveProjectMemoryRoot(cwd: string): string {
  if (getGitTopLevel(cwd) || findWorkspaceRoot(cwd)) return cwd;
  return findProjectRoot(cwd) ?? cwd;
}

/**
 * Project memory root for a hook payload or CLI directory that may be a subdirectory of a repository or workspace.
 * Anchors to the repository/worktree root first, as the session state paths do, so a hook and the memory tools
 * address the same files.
 */
export function resolveAnchoredProjectMemoryRoot(cwd: string): string {
  return resolveProjectMemoryRoot(resolveSessionStateAnchor(cwd));
}

/** The memory root of a session directory, or the reason OMC_MEMORY=1 refuses it. */
export type SessionMemoryRoot =
  | { ok: true; root: string; sharedLegacy: string | null }
  | { ok: false; reason: string };

/**
 * The memory root of a session directory, which the wiki tools and the wiki hooks both address. Under OMC_MEMORY=1 it is the
 * project root of resolveMemoryLocation(dir), decided before any git toplevel or project marker is looked at. Otherwise it is
 * resolveAnchoredProjectMemoryRoot(dir).
 */
export function resolveSessionMemoryRoot(dir: string): SessionMemoryRoot {
  if (!memorySwitch('memory', process.env)) return { ok: true, root: resolveAnchoredProjectMemoryRoot(dir), sharedLegacy: null };
  const location = resolveMemoryLocation(dir, process.env);
  return location.ok
    ? { ok: true, root: location.projectRoot, sharedLegacy: location.sharedLegacy }
    : { ok: false, reason: location.reason };
}

/**
 * The project memory root a hook reads and writes for `dir`, or null when it has none. Under OMC_MEMORY=1 it is the root of
 * resolveSessionMemoryRoot, and a location it refuses is null, so the hook reads and writes nothing. Otherwise it is the
 * nearest project marker, as before.
 */
export function resolveHookMemoryRoot(dir: string): string | null {
  if (!memorySwitch('memory', process.env)) return findProjectRoot(dir);
  const session = resolveSessionMemoryRoot(dir);
  return session.ok ? session.root : null;
}

/**
 * Root of the memory utility data (observations, their projection and the effects recall reads). Under OMC_MEMORY=1 it is
 * the root of resolveSessionMemoryRoot(cwd), and a refused location throws with its reason. Otherwise it is the git top
 * level of `cwd`, or resolveProjectMemoryRoot(cwd) outside git.
 */
export function resolveMemoryUtilityRoot(cwd: string): string {
  if (!memorySwitch('memory', process.env)) return getGitTopLevel(cwd) ?? resolveProjectMemoryRoot(cwd);
  const session = resolveSessionMemoryRoot(cwd);
  if (!session.ok) throw new Error(`Memory location refused: ${session.reason}`);
  return session.root;
}

/**
 * The root `omc memory report` reads: the git top level of `cwd`, the root the session hook uses, else what
 * resolveProjectMemoryRoot gives. A report run from a subdirectory of a repository reads the repository's memory.
 */
export function resolveReportRoot(cwd: string): string {
  return getGitTopLevel(cwd) || resolveProjectMemoryRoot(cwd);
}

/**
 * The project memory root of a tool call's workingDirectory: the one project_memory_* writes to, and the one the write
 * guard reads notes and directives from.
 *
 * Without OMC_MEMORY=1, validateWorkingDirectory maps a linked worktree given here to the session's worktree root, so the
 * notes of every worktree of the session are stored in one place. Wiki pages resolve through resolveWikiRoot instead,
 * which keeps a linked worktree itself.
 *
 * With OMC_MEMORY=1 it is resolveSessionMemoryRoot of the directory the call runs in, the root the wiki uses, so a note
 * and the wiki of one session are in one place. A foreign repository throws ForeignWorkingDirectoryError, as the wiki
 * tools do, and a location refused by resolveSessionMemoryRoot throws with its reason.
 */
export function memoryRootOf(workingDirectory?: string): string {
  if (!memorySwitch('memory', process.env)) return resolveProjectMemoryRoot(validateWorkingDirectory(workingDirectory));
  const resolution = resolveWorkingDirectoryOrLinkedWorktree(workingDirectory);
  if (resolution.status === 'foreign_repository') {
    const roots = getCanonicalWorkingDirectoryRoots(resolution);
    throw new ForeignWorkingDirectoryError(roots.providedRoot, roots.trustedRoot, resolution.callerLabel);
  }
  const session = resolveSessionMemoryRoot(workingDirectory || trustedDirectory());
  if (!session.ok) throw new Error(`Memory location refused: ${session.reason}`);
  return session.root;
}
