/**
 * Provider-failure reports of a Claude team worker.
 *
 * A worker (OMC_TEAM_WORKER=<team>/<worker>) whose session ends on a provider
 * error (a rate limit, a login problem) has the error code and class written
 * to <worker dir>/provider-failure.json, so the leader can see the stop. The
 * file holds only the error code, its class, the launch attempt and a time:
 * never the error_details text or the response text.
 *
 * Switch: OMC_TEAM_WORKER_REPORTS=1. Any other value (unset, 0, ...) keeps
 * every function here inert: nothing is read or written.
 *
 * Environment read:
 *   OMC_TEAM_WORKER              <team>/<worker>, both parts path-safe names.
 *   OMC_TEAM_STATE_ROOT          absolute team state root; the worker directory
 *                                is <root>/workers/<worker> and must exist.
 *   OMC_WORKER_LAUNCH_ATTEMPT_ID the worker's launch attempt (optional).
 */

import { readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';

export const PROVIDER_FAILURE_FILE = 'provider-failure.json';
/** A repeat of the same error and launch attempt within this window sends no second message. */
export const NOTIFY_WINDOW_MS = 10 * 60 * 1000;

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ERROR_CODE = /^[a-z_]{1,64}$/;

export function reportsEnabled(env = process.env) {
  return env.OMC_TEAM_WORKER_REPORTS === '1';
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function attemptIdOf(env) {
  const value = String(env.OMC_WORKER_LAUNCH_ATTEMPT_ID ?? '').trim();
  return value === '' ? null : value;
}

/**
 * The team, worker and paths of this worker, or null. Never creates a
 * directory: a missing worker directory yields null.
 */
export function teamWorkerContext(env = process.env) {
  if (!reportsEnabled(env)) return null;
  const parts = String(env.OMC_TEAM_WORKER ?? '').split('/');
  if (parts.length !== 2) return null;
  const [team, worker] = parts;
  if (!NAME.test(team) || !NAME.test(worker)) return null;
  const root = env.OMC_TEAM_STATE_ROOT;
  if (typeof root !== 'string' || !isAbsolute(root)) return null;
  const workerDir = join(root, 'workers', worker);
  if (!isDirectory(workerDir)) return null;
  return { team, worker, root, workerDir };
}

/** True when the file holds the same error and launch attempt, written less than NOTIFY_WINDOW_MS ago. */
function repeatsRecentError(path, error, attempt) {
  try {
    const previous = JSON.parse(readFileSync(path, 'utf8'));
    const age = Date.now() - Date.parse(previous.at);
    return previous.error === error
      && previous.launch_attempt_id === attempt
      && age >= 0
      && age < NOTIFY_WINDOW_MS;
  } catch {
    return false;
  }
}

/**
 * Record the session's provider error in the worker's file. `data` is the
 * StopFailure payload (only its `error` field is read); `errorClass` is the
 * class of that code from stop-failure-record.mjs. An error code that is not
 * lowercase letters and underscores is recorded as "unknown".
 *
 * Returns null when nothing was recorded (no worker context, or the write
 * failed). Otherwise returns { team, worker, error, notify }: `notify` is false
 * when the previous file holds the same error and launch attempt and is
 * younger than NOTIFY_WINDOW_MS, so the leader is messaged once, not per stop.
 */
export function recordProviderFailure(data, errorClass, env = process.env) {
  const ctx = teamWorkerContext(env);
  if (!ctx) return null;
  const error = data && typeof data.error === 'string' && ERROR_CODE.test(data.error) ? data.error : 'unknown';
  const attempt = attemptIdOf(env);
  const path = join(ctx.workerDir, PROVIDER_FAILURE_FILE);
  const notify = !repeatsRecentError(path, error, attempt);
  try {
    atomicWriteFileSync(path, JSON.stringify({
      schema_version: 1,
      error,
      error_class: typeof errorClass === 'string' ? errorClass : 'unknown',
      launch_attempt_id: attempt,
      at: new Date().toISOString(),
    }));
  } catch {
    return null;
  }
  return { team: ctx.team, worker: ctx.worker, error, notify };
}

/** Remove the worker's provider-failure file: the worker's turn ended normally. Writes nothing. */
export function clearProviderFailure(env = process.env) {
  const ctx = teamWorkerContext(env);
  if (!ctx) return;
  try {
    rmSync(join(ctx.workerDir, PROVIDER_FAILURE_FILE), { force: true });
  } catch {
    // best effort: a file that cannot be removed is reported again on the next failure
  }
}
