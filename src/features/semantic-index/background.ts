/**
 * The build that SessionStart runs in a detached child (scripts/session-start.mjs, flag --semantic-index-build). It does
 * nothing unless OMC_SEMANTIC_INDEX is 1 and OMC_DISABLE_TOOLS does not name the semantic group. One build per project
 * runs at a time (the lock is in build-lock.ts): a build that finds the lock held by a live process returns null, and
 * `omc index status` shows the build as running. A failed build is recorded next to the index, so the next session and
 * `omc index status` can say why the index is empty or stale.
 */

import { realpathSync } from 'fs';
import { homedir } from 'os';
import { dirname, resolve } from 'path';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { semanticIndexEnabled, readSemanticConfig } from './config.js';
import { takeBuildLock } from './build-lock.js';
import { buildIndex, type BuildResult } from './indexer.js';
import { clearAutoBuildError, semanticIndexDbPath, writeAutoBuildError } from './store.js';

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Why an automatic build refuses this root, or null. The home directory and the filesystem root hold far more than one
 * project, so they are compared by their real paths and never indexed on their own.
 */
export function automaticBuildRefusal(root: string, home: string = homedir()): string | null {
  const real = realPath(root);
  if (real === realPath(home)) return 'automatic build refused: the home directory is not a project';
  if (dirname(real) === real) return 'automatic build refused: the filesystem root is not a project';
  return null;
}

export async function runBackgroundBuild(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BuildResult | null> {
  if (!semanticIndexEnabled(env)) return null;
  const root = validateWorkingDirectory(directory);
  const dbPath = semanticIndexDbPath(root);
  const refusal = automaticBuildRefusal(root);
  if (refusal !== null) {
    writeAutoBuildError(dbPath, new Error(refusal));
    return null;
  }
  let release: (() => void) | null;
  try {
    release = takeBuildLock(dbPath);
  } catch (error) {
    writeAutoBuildError(dbPath, error, env.OMC_SEMANTIC_API_KEY);
    throw error;
  }
  if (release === null) return null;
  try {
    const result = await buildIndex({ root, dbPath, config: readSemanticConfig(env) });
    clearAutoBuildError(dbPath);
    return result;
  } catch (error) {
    writeAutoBuildError(dbPath, error);
    throw error;
  } finally {
    release();
  }
}
