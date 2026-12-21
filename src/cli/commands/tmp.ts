/**
 * `omc tmp` — inspect and clean the temp files tracked under OMC_TEMP_CLEANUP (scripts/lib/temp-tracker.mjs).
 */
import { join } from 'node:path';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot, getWorktreeRoot, isSensitiveStateLocation } from '../../lib/worktree-paths.js';
import { forgetTempPath, listTempTracked, sweepTempCleanup } from '../../../scripts/lib/temp-tracker.mjs';

export type TmpAction = 'status' | 'dry-run' | 'clean' | 'forget';

export interface TmpCommandOptions {
  cwd: string;
  filePath?: string;
  env?: NodeJS.ProcessEnv;
}

function formatPaths(paths: string[]): string {
  return paths.map((path) => `  ${path}`).join('\n');
}

function resolveTmpAnchor(cwd: string, env: NodeJS.ProcessEnv): string {
  const workspaceRoot = findWorkspaceRoot(cwd, env);
  if (workspaceRoot && (env.OMC_STATE_DIR || !isSensitiveStateLocation(workspaceRoot))) return workspaceRoot;
  const resolveRoot = env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
  return resolveRoot(cwd) ?? cwd;
}

/**
 * State dirs for the project at `cwd`: the normalized store first, then the
 * original-cwd store for records written before root normalization.
 */
function resolveTmpStateDirs(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const normalized = join(getOmcRoot(resolveTmpAnchor(cwd, env), env), 'state');
  const legacy = join(getOmcRoot(cwd, env), 'state');
  return legacy === normalized ? [normalized] : [normalized, legacy];
}

/** Runs one `omc tmp` action against the tracked state of the project at `cwd` and returns the text to print. */
export function runTmpCommand(action: TmpAction, options: TmpCommandOptions): string {
  const env = options.env ?? process.env;
  const stateDirs = resolveTmpStateDirs(options.cwd, env);
  switch (action) {
    case 'status': {
      const rows = [
        ...new Map(
          stateDirs
            .flatMap((stateDir) => listTempTracked(stateDir))
            .map((row) => [`${row.sessionId}\u0000${row.path}\u0000${row.trackedAt}`, row]),
        ).values(),
      ];
      if (rows.length === 0) return 'No tracked temp files.';
      return rows
        .map((row) => `[${row.category}] ${row.path} (${row.size} B, tracked ${row.trackedAt}, session ${row.sessionId})`)
        .join('\n');
    }
    case 'dry-run': {
      const candidates = stateDirs.flatMap((stateDir) => sweepTempCleanup({ stateDir, dryRun: true }).candidates);
      if (candidates.length === 0) return 'Nothing to delete.';
      return `Would delete ${candidates.length} file(s):\n${formatPaths(candidates)}`;
    }
    case 'clean': {
      const deleted = stateDirs.flatMap((stateDir) => sweepTempCleanup({ stateDir }).deleted);
      if (deleted.length === 0) return 'Nothing to delete.';
      return `Deleted ${deleted.length} file(s):\n${formatPaths(deleted)}`;
    }
    case 'forget': {
      if (!options.filePath) throw new Error('omc tmp forget needs a path');
      const filePath = options.filePath;
      const removed = stateDirs.reduce(
        (total, stateDir) => total + forgetTempPath({ stateDir, filePath }),
        0,
      );
      return removed > 0
        ? `Forgot ${removed} tracked row(s); the file stays.`
        : `Not tracked: ${filePath}`;
    }
  }
}
