import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { observationsOn } from './observation-store.mjs';

/**
 * Starts the observer of a project as a detached process and does not wait for it. The hook that calls this returns at once.
 * `exclude` is the session that is still running (left out of the run). Returns false when nothing was started.
 */
export function startObserverInBackground({ directory, exclude = '', env = process.env }) {
  if (!observationsOn(env) || env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../observer.mjs', import.meta.url)), directory, exclude], {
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
