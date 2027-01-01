import { spawn as startProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Starts the indexing of a repository (scripts/checkpoint-warmup.mjs) as a detached process and does not wait for it. The hook that calls this
 * returns at once. Returns false when nothing was started, including from a background child, so the warm-up never starts another one.
 */
export function startCheckpointWarmup(directory, { maxFileBytes, env = process.env, spawn = startProcess } = {}) {
  if (env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  try {
    const args = [fileURLToPath(new URL('../checkpoint-warmup.mjs', import.meta.url)), directory];
    if (maxFileBytes !== undefined) args.push(String(maxFileBytes));
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    // spawn reports most failures (EMFILE, EPERM, ENOMEM) through an async 'error' event; the hook must not fail on it.
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
