/**
 * Removes state files that no live session still uses. Called by cleanupTransientState at session end.
 *
 * A file in the state root is removed only when all of these hold:
 * - it is a .json file and not work-context.json or plan-attest.json (a user preference and the attestation registry);
 * - it is older than its threshold: STATE_MAX_AGE_MS, or ORPHAN_AGE_MS for a session-suffixed `*-session-<id>.json`;
 * - its session is known: the id in its name, or its `session_id` field. A file with no valid id stays;
 * - its session shows no life sign: the session-started.json of that session, or the transcript that marker names,
 *   was changed within LIFE_WINDOW_MS;
 * - it is not an active mode state (`active: true`, or a live skill slot in skill-active-state.json).
 *
 * SQLite databases, lock files and every file this module cannot attribute to a session are never removed.
 */
import * as fs from 'fs';
import * as path from 'path';

const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_MAX_AGE_MS = 7 * DAY_MS;
const ORPHAN_AGE_MS = DAY_MS;
const LIFE_WINDOW_MS = DAY_MS;
const SESSION_STARTED_MARKER_FILE = 'session-started.json';
const SESSION_NAME_PATTERN = /-session-([a-zA-Z0-9_-]+)\.json$/;
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const KEPT_STATE_FILES: ReadonlySet<string> = new Set(['work-context.json', 'plan-attest.json']);

function readJsonObject(filePath: string): Record<string, any> | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function changedWithin(filePath: string, now: number): boolean {
  try {
    return now - fs.statSync(filePath).mtimeMs < LIFE_WINDOW_MS;
  } catch {
    return false;
  }
}

/** A session shows life when its SessionStart marker, or the transcript that marker names, changed recently. */
function sessionShowsLife(stateDir: string, sessionId: string, now: number): boolean {
  const marker = path.join(stateDir, 'sessions', sessionId, SESSION_STARTED_MARKER_FILE);
  if (changedWithin(marker, now)) return true;
  const transcript = readJsonObject(marker)?.transcript_path;
  return typeof transcript === 'string' && transcript.length > 0 && changedWithin(transcript, now);
}

/** The session a state file belongs to: the id in its name, else its session_id field. Undefined when neither is a valid id. */
function sessionOf(file: string, body: Record<string, any> | undefined): string | undefined {
  const named = SESSION_NAME_PATTERN.exec(file)?.[1];
  const id = named ?? (typeof body?.session_id === 'string' ? body.session_id : undefined);
  return id !== undefined && SAFE_SESSION_ID_PATTERN.test(id) ? id : undefined;
}

/** The v2 skill ledger has no top-level `active`: a workflow slot without `completed_at` is live, and so is an active support skill. */
function hasLiveSkillSlot(state: Record<string, any>): boolean {
  const slots = Object.values(state.active_skills ?? {}) as Array<{ completed_at?: string | null } | null>;
  return slots.some((slot) => !!slot && !slot.completed_at) || state.support_skill?.active === true;
}

/**
 * Removes the stale state files of `stateDir` (the `.omc/state` directory) and returns how many it removed.
 * `modeStateFiles` names the mode state files whose `active` flag keeps them.
 */
export function sweepStaleSessionState(stateDir: string, modeStateFiles: ReadonlySet<string>, now: number = Date.now()): number {
  let files: string[];
  try {
    files = fs.readdirSync(stateDir);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const file of files) {
    if (!file.endsWith('.json') || KEPT_STATE_FILES.has(file)) continue;
    const filePath = path.join(stateDir, file);
    try {
      const stats = fs.statSync(filePath);
      if (!stats.isFile()) continue;
      const threshold = SESSION_NAME_PATTERN.test(file) ? ORPHAN_AGE_MS : STATE_MAX_AGE_MS;
      if (now - stats.mtimeMs < threshold) continue;

      const body = readJsonObject(filePath);
      const sessionId = sessionOf(file, body);
      if (sessionId === undefined) continue;
      if (sessionShowsLife(stateDir, sessionId, now)) continue;
      if (modeStateFiles.has(file) && body !== undefined
        && (body.active === true || (file === 'skill-active-state.json' && hasLiveSkillSlot(body)))) continue;

      fs.unlinkSync(filePath);
      removed++;
    } catch {
      // The file vanished or cannot be removed; leave it.
    }
  }
  return removed;
}
