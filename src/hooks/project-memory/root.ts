/**
 * Project memory root resolution shared by the session hook, the MCP tools,
 * the wiki and the CLI, so that they address the same memory file.
 */

import { findWorkspaceRoot, getGitTopLevel } from '../../lib/worktree-paths.js';
import { findProjectRoot } from '../rules-injector/finder.js';

/**
 * Return the project root whose memory file a caller should use for `cwd`.
 *
 * A directory inside a git repository resolves to the top level of that repository, so every directory of one repository
 * shares one memory file. Workspaces keep the path the caller already resolved. Other directories use the nearest project
 * marker, or `cwd` when none exists.
 */
export function resolveProjectMemoryRoot(cwd: string): string {
  const repository = getGitTopLevel(cwd);
  if (repository) return repository;
  if (findWorkspaceRoot(cwd)) return cwd;
  return findProjectRoot(cwd) ?? cwd;
}
