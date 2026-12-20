/**
 * `omc tmp` — inspect and clean the temp files tracked under OMC_TEMP_CLEANUP (scripts/lib/temp-tracker.mjs),
 * track a file by hand, and delete stale OMC temp directories with `deep`.
 */
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  deleteDeepCandidates,
  forgetTempPath,
  listDeepCandidates,
  listTempTracked,
  recordTempFile,
  sweepTempCleanup,
} from '../../../scripts/lib/temp-tracker.mjs';

export type TmpAction = 'status' | 'dry-run' | 'clean' | 'forget' | 'track' | 'deep';

export interface TmpCommandOptions {
  cwd: string;
  filePath?: string;
  category?: string;
  yes?: boolean;
}

export interface TmpResult {
  output: string;
  exitCode: number;
}

/** Rows written by `omc tmp track` belong to this session id; no session ends under it, so its rows wait for `forget`. */
const MANUAL_SESSION_ID = 'manual';

function formatPaths(paths: string[]): string {
  return paths.map((path) => `  ${path}`).join('\n');
}

function done(output: string, exitCode = 0): TmpResult {
  return { output, exitCode };
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The cwd is the project for the project-dir rule only when it lies strictly inside the temp root. A cwd at or above the
 * temp root would otherwise make every temp file look like project content.
 */
function projectDirOf(cwd: string): string | undefined {
  const rel = relative(realpathOr(tmpdir()), realpathOr(cwd));
  const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  return inside ? cwd : undefined;
}

/** Runs one `omc tmp` action against the tracked state of the project at `cwd`; the exit code is 0 unless refused. */
export function runTmpCommand(action: TmpAction, options: TmpCommandOptions): TmpResult {
  const stateDir = join(getOmcRoot(options.cwd), 'state');
  switch (action) {
    case 'status': {
      const rows = listTempTracked(stateDir);
      if (rows.length === 0) return done('No tracked temp files.');
      return done(
        rows
          .map((row) => `[${row.category}] ${row.path} (${row.size} B, tracked ${row.trackedAt}, session ${row.sessionId})`)
          .join('\n'),
      );
    }
    case 'dry-run': {
      const { candidates } = sweepTempCleanup({ stateDir, dryRun: true });
      if (candidates.length === 0) return done('Nothing to delete.');
      return done(`Would delete ${candidates.length} file(s):\n${formatPaths(candidates)}`);
    }
    case 'clean': {
      const { deleted } = sweepTempCleanup({ stateDir });
      if (deleted.length === 0) return done('Nothing to delete.');
      return done(`Deleted ${deleted.length} file(s):\n${formatPaths(deleted)}`);
    }
    case 'forget': {
      if (!options.filePath) throw new Error('omc tmp forget needs a path');
      const removed = forgetTempPath({ stateDir, filePath: options.filePath });
      return done(
        removed > 0 ? `Forgot ${removed} tracked row(s); the file stays.` : `Not tracked: ${options.filePath}`,
      );
    }
    case 'track': {
      if (!options.filePath || !options.category) throw new Error('omc tmp track needs a path and a category (test or temp)');
      const path = resolve(options.cwd, options.filePath);
      const result = recordTempFile({
        stateDir,
        sessionId: MANUAL_SESSION_ID,
        filePath: path,
        category: options.category,
        projectDir: projectDirOf(options.cwd),
      });
      if (!result.ok) return done(`Refused by rule ${result.rule}: ${path}`, 1);
      return done(result.added ? `Tracked ${result.path} as ${options.category}.` : `Already tracked: ${result.path}`);
    }
    case 'deep': {
      const candidates = listDeepCandidates({ stateDir });
      const items = [...candidates.dirs, ...candidates.files];
      if (items.length === 0) return done('Nothing to delete.');
      if (!options.yes) {
        return done(`Would delete ${items.length} item(s); run with --yes to delete:\n${formatPaths(items)}`, 1);
      }
      const deleted = deleteDeepCandidates({ stateDir, ...candidates });
      if (deleted.length === 0) return done('Nothing deleted; see temp-cleanup.log.', 1);
      return done(`Deleted ${deleted.length} item(s):\n${formatPaths(deleted)}`);
    }
  }
}
