// Active unattended mode of a session (ralph, autopilot, team, ultragoal, graph), shared by the budget hooks.
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// graph runs are one file per run: <state>/state/graph-runs/<run>.json, written by `omc graph run` (setGraphRunState
// in src/cli/graph.ts). A run counts while its state is active and its pid is alive, so a killed run never counts.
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

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/** The first live graph run: { mode: 'graph', startedAt } or null. */
function activeGraphRun(stateRoot, sessionId) {
  const dir = join(stateRoot, 'state', 'graph-runs');
  if (!existsSync(dir)) return null;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    const state = readJson(join(dir, file));
    if (!state || state.active !== true || !Number.isInteger(state.pid) || !pidAlive(state.pid)) continue;
    if (typeof state.session_id === 'string' && sessionId && state.session_id !== sessionId) continue;
    return { mode: 'graph', startedAt: typeof state.started_at === 'string' ? state.started_at : null };
  }
  return null;
}

/**
 * The first guarded mode running for this session: { mode, startedAt } or null. A state that is unreadable,
 * belongs to another session, or is stale never counts as running. A graph run counts only while its pid is alive.
 */
export async function activeUnattendedRun(stateRoot, sessionId, now = Date.now()) {
  for (const mode of GUARDED_MODES) {
    try {
      if (mode === 'graph') {
        const run = activeGraphRun(stateRoot, sessionId);
        if (run !== null) return run;
        continue;
      }
      const path = modeStatePath(stateRoot, mode, sessionId);
      if (!existsSync(path)) continue;
      const state = readJson(path);
      if (!state || state.active !== true) continue;
      if (typeof state.session_id === 'string' && sessionId && state.session_id !== sessionId) continue;
      if (isStale(state, now)) continue;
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
