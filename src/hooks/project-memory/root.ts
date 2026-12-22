/**
 * Project memory root resolution shared by the session hook, the MCP tools,
 * the wiki and the CLI, so that they address the same memory file.
 */

import { findWorkspaceRoot, getGitTopLevel } from '../../lib/worktree-paths.js';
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
