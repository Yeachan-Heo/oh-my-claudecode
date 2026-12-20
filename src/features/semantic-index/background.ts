/**
 * The build that SessionStart runs in a detached child (scripts/session-start.mjs, flag --semantic-index-build). It does
 * nothing unless OMC_SEMANTIC_INDEX is 1 and OMC_DISABLE_TOOLS does not name the semantic group. One build per project
 * runs at a time (the lock is in build-lock.ts): a build that finds the lock held by a live process returns null, and
 * `omc index status` shows the build as running. A failed build is recorded next to the index, so the next session and
 * `omc index status` can say why the index is empty or stale.
 */

import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { semanticIndexEnabled, readSemanticConfig } from './config.js';
import { takeBuildLock } from './build-lock.js';
import { buildIndex, type BuildResult } from './indexer.js';
import { clearAutoBuildError, semanticIndexDbPath, writeAutoBuildError } from './store.js';

export async function runBackgroundBuild(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BuildResult | null> {
  if (!semanticIndexEnabled(env)) return null;
  const root = validateWorkingDirectory(directory);
  const dbPath = semanticIndexDbPath(root);
  const release = takeBuildLock(dbPath);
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
