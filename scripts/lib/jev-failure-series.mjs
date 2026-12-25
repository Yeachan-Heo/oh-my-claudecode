// Ends the repeated-failure series of a call that now succeeds (PostToolUse, post-tool-verifier.mjs).
// post-tool-use-failure.mjs stores in the session's last-tool-error-state.json the call key (callKey)
// of the call that failed last. A successful call with the same key ends that series: the state file
// is removed under the same lock the failure hook takes, so the next failure of that command starts a
// new series. A different call, or a state without the key, leaves the state alone.
import { existsSync, readFileSync, unlinkSync } from 'fs';
import { join, resolve, sep } from 'path';
import { withStateFileLockAtPathSync } from './atomic-write.mjs';
import { callKey } from './jev-failure-signature.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';

const SESSION_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const SERIES_STATE_FILE = 'last-tool-error-state.json';

// The failure hook takes the state root of the call's directory only when it lies inside the hook's
// own working directory, and of the working directory otherwise. This resolves the same root.
function failureHookDirectory(directory) {
  const base = resolve(process.cwd());
  const target = resolve(directory);
  return target === base || target.startsWith(base + sep) ? directory : process.cwd();
}

// The call key of a series state written by post-tool-use-failure.mjs (version 2), or undefined.
function seriesCallKey(statePath) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf-8'));
    return state && state.version === 2 ? state.call_key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Removes the session's failure series when the successful call has the call key the series was
 * started by. Fail-open: an unreadable state or a busy lock leaves the state as it is.
 */
export async function clearFailureSeriesOnSuccess(directory, sessionId, toolName, toolInput) {
  // A background launch reports before the command runs: its PostToolUse is not a result, so it does not end the series.
  if (toolInput && toolInput.run_in_background === true) return;
  try {
    if (!sessionId || !SESSION_ID_REGEX.test(sessionId)) return;
    const root = await resolveOmcStateRoot(failureHookDirectory(directory));
    const statePath = join(root, 'state', 'sessions', sessionId, SERIES_STATE_FILE);
    if (!existsSync(statePath)) return;
    const key = callKey(toolName, toolInput);
    if (seriesCallKey(statePath) !== key) return;
    withStateFileLockAtPathSync(`${statePath}.lock`, () => {
      if (seriesCallKey(statePath) === key) unlinkSync(statePath);
    }, true, 50, 600, 900, 1800);
  } catch { /* fail-open: the series stays as it is */ }
}
