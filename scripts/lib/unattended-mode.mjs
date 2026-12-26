// Live unattended runs of a session (ralph, autopilot, team, ultragoal, graph), shared by the budget hooks and
// `omc budget usd`. This module is the one place that decides whether a run is live.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';

// graph runs are one file per run: <state>/state/graph-runs/<run>.json, written by `omc graph run` (setGraphRunState
// in src/cli/graph.ts). A run counts while its state is active and its pid is alive, so a killed run never counts.
export const GUARDED_MODES = ['ralph', 'autopilot', 'team', 'ultragoal', 'graph'];

// A mode state not touched for this long is not live (same threshold as isStaleState in scripts/persistent-mode.mjs).
// A state whose session made a tool call within the same window stays live: a run that keeps using tools keeps running.
const STALE_STATE_THRESHOLD_MS = 2 * 60 * 60 * 1000;

function modeStatePath(stateRoot, mode, sessionId) {
  // session-scoped first, legacy fallback (mirrors resolveSessionStatePaths)
  const scoped = sessionId ? join(sessionDir(stateRoot, sessionId), `${mode}-state.json`) : null;
  if (scoped && existsSync(scoped)) return scoped;
  return join(stateRoot, 'state', `${mode}-state.json`);
}

function sessionDir(stateRoot, sessionId) {
  return join(stateRoot, 'state', 'sessions', sessionId);
}

function sessionIdsOf(stateRoot) {
  const dir = join(stateRoot, 'state', 'sessions');
  return existsSync(dir) ? readdirSync(dir) : [];
}

function isStale(state, now) {
  const times = [state.last_checked_at, state.updated_at, state.started_at]
    .map((value) => (typeof value === 'string' && value ? Date.parse(value) : NaN))
    .filter(Number.isFinite);
  if (times.length === 0) return true;
  return now - Math.max(...times) > STALE_STATE_THRESHOLD_MS;
}

/** A mode state is live when it is fresh, or its session made a tool call (toolAt, ms) within the window. */
function isLive(state, now, toolAt) {
  if (!isStale(state, now)) return true;
  return toolAt !== null && now - toolAt <= STALE_STATE_THRESHOLD_MS;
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

function startedOf(state) {
  return typeof state.started_at === 'string' ? state.started_at : null;
}

/** Earliest start first; a run without a start time goes last. */
function earliestFirst(runs) {
  const time = (run) => {
    const value = Date.parse(run.startedAt ?? '');
    return Number.isFinite(value) ? value : Infinity;
  };
  return runs.sort((a, b) => (time(a) === time(b) ? 0 : time(a) < time(b) ? -1 : 1));
}

function graphRunFiles(stateRoot) {
  const dir = join(stateRoot, 'state', 'graph-runs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => join(dir, file));
}

/** The state of a graph run that is active with a live pid, or null. */
function liveGraphState(path) {
  const state = readJson(path);
  if (!state || state.active !== true || !Number.isInteger(state.pid) || !pidAlive(state.pid)) return null;
  return state;
}

/** Time (ms) of the last tool call of this session, or null. Written by noteToolCall. */
export function lastToolCallAt(stateRoot, sessionId) {
  if (!sessionId) return null;
  const value = readJson(join(sessionDir(stateRoot, sessionId), 'tool-activity.json'));
  const time = typeof value?.last_tool_at === 'string' ? Date.parse(value.last_tool_at) : NaN;
  return Number.isFinite(time) ? time : null;
}

/**
 * Records a tool call of this session, when the session has a run (stale or not). The call keeps the run live from
 * now on, so the budget judges this very call with the run live. Only the time of the last call is kept.
 */
export function noteToolCall(stateRoot, sessionId, now = Date.now()) {
  if (!sessionId || unattendedRuns(stateRoot, sessionId, now, now).length === 0) return;
  const path = join(sessionDir(stateRoot, sessionId), 'tool-activity.json');
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ last_tool_at: new Date(now).toISOString() }), 'utf8');
  renameSync(tmp, path);
}

/**
 * The live runs of one session, earliest start first: [{ mode, startedAt }]. A state of another session never counts;
 * an unscoped (legacy) state counts for any session. toolAt defaults to the session's last tool call.
 */
export function unattendedRuns(stateRoot, sessionId, now = Date.now(), toolAt = lastToolCallAt(stateRoot, sessionId)) {
  const runs = [];
  for (const mode of GUARDED_MODES) {
    try {
      if (mode === 'graph') {
        for (const path of graphRunFiles(stateRoot)) {
          const state = liveGraphState(path);
          if (state === null) continue;
          if (typeof state.session_id === 'string' && sessionId && state.session_id !== sessionId) continue;
          runs.push({ mode, startedAt: startedOf(state) });
        }
        continue;
      }
      const state = readJson(modeStatePath(stateRoot, mode, sessionId));
      if (!state || state.active !== true) continue;
      if (typeof state.session_id === 'string' && sessionId && state.session_id !== sessionId) continue;
      if (!isLive(state, now, toolAt)) continue;
      runs.push({ mode, startedAt: startedOf(state) });
    } catch {
      // unreadable state files never trigger the guard
    }
  }
  return earliestFirst(runs);
}

/** The first live run of the session: { mode, startedAt } or null. */
export async function activeUnattendedRun(stateRoot, sessionId, now = Date.now()) {
  return unattendedRuns(stateRoot, sessionId, now)[0] ?? null;
}

/** The mode name of the active run, or null. */
export async function activeUnattendedMode(stateRoot, sessionId) {
  return (await activeUnattendedRun(stateRoot, sessionId))?.mode ?? null;
}

/**
 * Every live run under the state root, each once, with the session that owns it:
 * { mode, session_id, startedAt, source }. Used by `omc budget usd` when the session id is not known.
 */
export function liveRunCandidates(stateRoot, now = Date.now()) {
  const found = [];
  for (const owner of [null, ...sessionIdsOf(stateRoot)]) {
    for (const mode of GUARDED_MODES) {
      if (mode === 'graph') continue;
      const source = owner === null ? join(stateRoot, 'state', `${mode}-state.json`) : join(sessionDir(stateRoot, owner), `${mode}-state.json`);
      const state = readJson(source);
      if (!state || state.active !== true) continue;
      const session = typeof state.session_id === 'string' ? state.session_id : owner;
      if (!isLive(state, now, lastToolCallAt(stateRoot, session))) continue;
      found.push({ mode, session_id: session, startedAt: startedOf(state), source });
    }
  }
  for (const source of graphRunFiles(stateRoot)) {
    const state = liveGraphState(source);
    if (state === null) continue;
    const session = typeof state.session_id === 'string' ? state.session_id : null;
    found.push({ mode: 'graph', session_id: session, startedAt: startedOf(state), source });
  }
  return found;
}
