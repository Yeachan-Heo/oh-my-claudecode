/* global process */
// Starts the semantic index build of a project in a detached child at SessionStart, while OMC_SEMANTIC_INDEX is 1. With
// the switch off, or inside a background child, no process starts. The child is session-start.mjs itself, run with the
// build flag, so it answers the hook at once and loads the build module only in the child.
import { spawn as nodeSpawn } from 'node:child_process';

export const SEMANTIC_INDEX_BUILD_FLAG = '--semantic-index-build';

/**
 * @param {string} directory the project root the session runs in
 * @param {{ env?: Record<string, string | undefined>, execPath?: string, script: string, spawn?: typeof nodeSpawn }} options
 * @returns {boolean} whether a child was started
 */
export function startSemanticIndexBuild(directory, { env = process.env, execPath = process.execPath, script, spawn = nodeSpawn }) {
  if (env.OMC_SEMANTIC_INDEX !== '1' || env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  try {
    const child = spawn(execPath, [script, SEMANTIC_INDEX_BUILD_FLAG, directory], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    // The build is best-effort and must never delay SessionStart.
    return false;
  }
}
