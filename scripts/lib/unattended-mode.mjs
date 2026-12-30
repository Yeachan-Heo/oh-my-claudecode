// Live unattended runs of a session (ralph, autopilot, team, ultragoal, graph), shared by the budget hooks and
// `omc budget usd`. This module is the one place that decides whether a run is live.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

// graph runs are one file per run: <state>/state/graph-runs/<run>.json, written by `omc graph run` (setGraphRunState
// in src/cli/graph.ts). A run counts while its state is active and its pid is alive, so a killed run never counts.
export const GUARDED_MODES = ['ralph', 'autopilot', 'team', 'ultragoal', 'graph'];

// A mode state not touched for this long is not live (same threshold as isStaleState in scripts/persistent-mode.mjs).
const STALE_STATE_THRESHOLD_MS = 2 * 60 * 60 * 1000;

// One file per session: <state>/state/sessions/<sid>/tool-activity.json = { last_tool_at, runs: [{ mode, started_at }] }.
// It records the last tool call of the session and the runs that call kept live. A new user prompt deletes it.
const TOOL_ACTIVITY_FILE = 'tool-activity.json';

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

// A state with no timestamp cannot be shown stale, so it stays live: a missing timestamp must never switch a run limit off.
function isStale(state, now) {
  const times = [state.last_checked_at, state.updated_at, state.started_at]
    .map((value) => (typeof value === 'string' && value ? Date.parse(value) : NaN))
    .filter(Number.isFinite);
  if (times.length === 0) return false;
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

function startedOf(state) {
  return typeof state.started_at === 'string' ? state.started_at : null;
}

function runKey(mode, startedAt) {
  return `${mode}|${startedAt ?? ''}`;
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

/** The session's last tool call: { at (ms), keys (run keys it kept live) }, or null. */
function activityOf(stateRoot, sessionId) {
  if (!sessionId) return null;
  const value = readJson(join(sessionDir(stateRoot, sessionId), TOOL_ACTIVITY_FILE));
  const at = typeof value?.last_tool_at === 'string' ? Date.parse(value.last_tool_at) : NaN;
  if (!Number.isFinite(at) || !Array.isArray(value.runs)) return null;
  return { at, keys: new Set(value.runs.map((run) => runKey(run.mode, run.started_at))) };
}

/**
 * A file-based run is live when its state is fresh, or when it is stale but the session's last tool call kept this
 * run live and that call is within the window. Tool calls only extend a run that was live just before them: a stale
 * run with no such call is never revived. A state without a session_id is never extended by tool calls.
 */
function isLive(state, mode, sessionId, now, activity) {
  if (!isStale(state, now)) return true;
  if (activity === null || now - activity.at > STALE_STATE_THRESHOLD_MS) return false;
  if (typeof state.session_id !== 'string' || state.session_id !== sessionId) return false;
  return activity.keys.has(runKey(mode, startedOf(state)));
}

/**
 * Records a tool call of this session. The call keeps alive the runs that are live right before it (fresh, or kept
 * live by the previous call); when none is live the call records nothing. Called before the budget judges the call.
 */
export function noteToolCall(stateRoot, sessionId, now = Date.now()) {
  if (!sessionId) return;
  const runs = unattendedRuns(stateRoot, sessionId, now);
  if (runs.length === 0) return;
  const path = join(sessionDir(stateRoot, sessionId), TOOL_ACTIVITY_FILE);
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const record = { last_tool_at: new Date(now).toISOString(), runs: runs.map((run) => ({ mode: run.mode, started_at: run.startedAt })) };
  writeFileSync(tmp, JSON.stringify(record), 'utf8');
  renameSync(tmp, path);
}

/** Deletes the tool activity of this session: a new user prompt starts a new turn, which keeps no run live by itself. */
export function clearToolActivity(stateRoot, sessionId) {
  if (!sessionId) return;
  rmSync(join(sessionDir(stateRoot, sessionId), TOOL_ACTIVITY_FILE), { force: true });
}

/**
 * The live runs of one session, earliest start first: [{ mode, startedAt }]. A state of another session never counts;
 * an unscoped (legacy) state counts for any session.
 */
export function unattendedRuns(stateRoot, sessionId, now = Date.now()) {
  const activity = activityOf(stateRoot, sessionId);
  return activeRuns(stateRoot, sessionId, (state, mode) => isLive(state, mode, sessionId, now, activity));
}

// States whose work has ended. Only strings count, so a field of another type never throws.
const ENDED_PHASES = new Set(['complete', 'completed', 'done', 'all-done', 'all_done', 'failed', 'cancelled', 'canceled', 'aborted', 'terminated', 'cancel']);

/**
 * Whether a mode state has ended: its first non-empty phase or status is a final one, or it names none and has a completion time
 * or a true `all_done` or `done`, the flags of a finished ultragoal.
 * The phase goes first, because state_write merges a new team or autopilot run into the old state, which leaves its completed_at.
 */
function hasEnded(state) {
  const named = [state.current_phase, state.phase, state.status].find((value) => typeof value === 'string' && value.trim() !== '');
  if (named !== undefined) return ENDED_PHASES.has(named.trim().toLowerCase());
  return (typeof state.completed_at === 'string' && state.completed_at !== '') || state.all_done === true || state.done === true;
}

/**
 * Whether the session is in an unattended run, for a guard that must not end before the run does. A state that names the
 * session counts however old it is, because a long turn does not touch it. A state that names no session would count in every
 * session, so it counts for STALE_STATE_THRESHOLD_MS after its last known time, and not at all without one. For autopilot and
 * team, state_write names the session and the time in `_meta` only (see getStateSessionOwner in src/lib/mode-state-io.ts).
 * A state that has ended (see hasEnded) does not count.
 */
export function inUnattendedRun(stateRoot, sessionId, now = Date.now()) {
  const ownerOf = (state) => state._meta?.sessionId || state.session_id;
  const isRecent = (state) => {
    const times = [state.last_checked_at, state.updated_at, state.started_at, state._meta?.updatedAt, state._meta?.written_at]
      .map((value) => (typeof value === 'string' ? Date.parse(value) : NaN))
      .filter(Number.isFinite);
    return times.length > 0 && now - Math.max(...times) <= STALE_STATE_THRESHOLD_MS;
  };
  if (activeRuns(stateRoot, sessionId, (state) => !hasEnded(state) && (ownerOf(state) ? ownerOf(state) === sessionId : isRecent(state))).length > 0) return true;
  // activeRuns reads the shared state of a mode only when the session has none of its own, and a run that ended leaves one.
  const inSharedRun = GUARDED_MODES.some((mode) => {
    if (mode === 'graph') return false;
    const state = readJson(join(stateRoot, 'state', `${mode}-state.json`));
    return state?.active === true && !hasEnded(state) && !ownerOf(state) && isRecent(state);
  });
  return inSharedRun || leadsTeam(stateRoot, sessionId);
}

/**
 * Whether the session leads a team of `omc team`, which writes no team-state.json. The config of the team names the session, also after
 * a /clear or /resume. A shutdown removes it, or marks it stopped when it keeps worktrees. The tasks are not read: the leader still merges
 * the work when they end.
 */
function leadsTeam(stateRoot, sessionId) {
  const teams = join(stateRoot, 'state', 'team');
  try {
    return Boolean(sessionId) && readdirSync(teams).some((name) => {
      const team = readJson(join(teams, name, 'config.json'));
      return team?.leader_session_id === sessionId && team.lifecycle_state !== 'stopped';
    });
  } catch {
    return false;
  }
}

/** The active runs one session can count, earliest start first. `live(state, mode)` judges the age of a state file; a graph run has a pid instead. */
function activeRuns(stateRoot, sessionId, live) {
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
      if (!live(state, mode)) continue;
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
      if (!isLive(state, mode, session, now, activityOf(stateRoot, session))) continue;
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
