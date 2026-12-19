/**
 * The build that SessionStart runs in a detached child (scripts/session-start.mjs, flag --semantic-index-build). It does
 * nothing unless OMC_SEMANTIC_INDEX is 1 and OMC_DISABLE_TOOLS does not name the semantic group. One build per project
 * runs at a time: a build that finds the lock held by a live process returns null. A failed build is recorded next to
 * the index, so the next session and `omc index status` can say why the index is empty or stale.
 */

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'fs';
import { dirname, join } from 'path';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { semanticIndexEnabled, readSemanticConfig } from './config.js';
import { buildIndex, type BuildResult } from './indexer.js';
import { clearAutoBuildError, semanticIndexDbPath, writeAutoBuildError } from './store.js';

const LOCK_FILE = 'build.lock';

function createLock(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeSync(fd, String(process.pid));
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Whether the lock holder is a live process. A lock without a valid pid, or one that is gone, is not live. */
function holderIsLive(path: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists under another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Takes the build lock of the project's index, or returns null while a live build holds it. */
function takeBuildLock(dbPath: string): (() => void) | null {
  const path = join(dirname(dbPath), LOCK_FILE);
  mkdirSync(dirname(dbPath), { recursive: true });
  if (!createLock(path)) {
    if (holderIsLive(path)) return null;
    rmSync(path, { force: true });
    if (!createLock(path)) return null;
  }
  return () => rmSync(path, { force: true });
}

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
