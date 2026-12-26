// Active unattended mode of a session (ralph, autopilot, team, ultragoal, graph), shared by the budget hooks.
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

// graph: `omc graph run` writes <state>/state/graph-state.json with active while a run executes; its pid must be alive.
export const GUARDED_MODES = ['ralph', 'autopilot', 'team', 'ultragoal', 'graph'];

// Same threshold as isStaleState in scripts/persistent-mode.mjs: a mode state not touched for this long is not a live run.
const STALE_STATE_THRESHOLD_MS = 2 * 60 * 60 * 1000;

function modeStatePath(stateRoot, mode, sessionId) {
  // session-scoped first, legacy fallback (mirrors resolveSessionStatePaths)
  const scoped = sessionId ? join(stateRoot, 'state', 'sessions', sessionId, `${mode}-state.json`) : null;
  if (scoped && existsSync(scoped)) return scoped;
  return join(stateRoot, 'state', `${mode}-state.json`);
}

function isStale(state, now) {
  const times = [state.last_checked_at, state.updated_at, state.started_at]
    .map((value) => (typeof value === 'string' && value ? Date.parse(value) : NaN))
    .filter(Number.isFinite);
  if (times.length === 0) return true;
  return now - Math.max(...times) > STALE_STATE_THRESHOLD_MS;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * The first guarded mode running for this session: { mode, startedAt } or null. A state that is unreadable,
 * belongs to another session, is stale, or (graph) whose process is gone never counts as running.
 */
export async function activeUnattendedRun(stateRoot, sessionId, now = Date.now()) {
  for (const mode of GUARDED_MODES) {
    try {
      const path = modeStatePath(stateRoot, mode, sessionId);
      if (!existsSync(path)) continue;
      const state = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
      if (!state || state.active !== true) continue;
      if (typeof state.session_id === 'string' && sessionId && state.session_id !== sessionId) continue;
      if (mode === 'graph') {
        if (!Number.isInteger(state.pid) || !pidAlive(state.pid)) continue;
      } else if (isStale(state, now)) {
        continue;
      }
      return { mode, startedAt: typeof state.started_at === 'string' ? state.started_at : null };
    } catch {
      // unreadable state files never trigger the guard
    }
  }
  return null;
}

/** The mode name of the active run, or null. */
export async function activeUnattendedMode(stateRoot, sessionId) {
  return (await activeUnattendedRun(stateRoot, sessionId))?.mode ?? null;
}
