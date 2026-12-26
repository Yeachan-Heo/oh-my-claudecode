// Active unattended mode of a session (ralph, autopilot, team, ultragoal), shared by the budget hooks.
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

// graph: `omc graph run` writes <state>/state/graph-state.json with active while a run executes.
export const GUARDED_MODES = ['ralph', 'autopilot', 'team', 'ultragoal', 'graph'];

function modeStatePath(stateRoot, mode, sessionId) {
  // session-scoped first, legacy fallback (mirrors resolveSessionStatePaths)
  const scoped = sessionId ? join(stateRoot, 'state', 'sessions', sessionId, `${mode}-state.json`) : null;
  if (scoped && existsSync(scoped)) return scoped;
  return join(stateRoot, 'state', `${mode}-state.json`);
}

/** The first guarded mode whose state file is active, or null. Unreadable state files never count as active. */
export async function activeUnattendedMode(stateRoot, sessionId) {
  for (const mode of GUARDED_MODES) {
    try {
      const path = modeStatePath(stateRoot, mode, sessionId);
      if (!existsSync(path)) continue;
      const state = JSON.parse(readFileSync(path, 'utf8'));
      if (state && state.active === true) return mode;
    } catch {
      // unreadable state files never trigger the guard
    }
  }
  return null;
}
