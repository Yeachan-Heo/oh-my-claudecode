// Ends the repeated-failure series of a call that now succeeds (PostToolUse, post-tool-verifier.mjs).
// post-tool-use-failure.mjs stores in the session's last-tool-error-state.json the call key (callKey)
// of each recent series: the latest one at the top level, the others in `series`. A successful call ends
// the series with its key: that entry is removed under the same lock the failure hook takes, and the
// other series stay. When none is left, the state file is removed, so the next failure starts a new series.
// A call without a series in the state leaves the state alone.
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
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

// The series of a session state written by post-tool-use-failure.mjs (version 2): the latest series
// first, then the kept ones in `series`. Entries without a string call key are skipped; [] otherwise.
function readSeriesEntries(statePath) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf-8'));
    if (!state || state.version !== 2) return [];
    const kept = Array.isArray(state.series) ? state.series : [];
    return [state, ...kept].filter((e) => e && typeof e === 'object' && typeof e.call_key === 'string');
  } catch {
    return [];
  }
}

/**
 * Removes the series of the successful call (the call key of one of the session's series). Fail-open:
 * an unreadable state or a busy lock leaves the state as it is.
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
    if (!readSeriesEntries(statePath).some((e) => e.call_key === key)) return;
    withStateFileLockAtPathSync(`${statePath}.lock`, () => {
      const entries = readSeriesEntries(statePath);
      if (!entries.some((e) => e.call_key === key)) return;
      const rest = entries.filter((e) => e.call_key !== key);
      if (rest.length === 0) {
        unlinkSync(statePath);
        return;
      }
      // Atomic replace: the failure hook may read the state at any time.
      const tmp = `${statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...rest[0], series: rest.slice(1) }, null, 2));
      renameSync(tmp, statePath);
    }, true, 50, 600, 900, 1800);
  } catch { /* fail-open: the series stays as it is */ }
}
