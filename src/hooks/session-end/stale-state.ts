/**
 * Removes stale files from the OMC state directory at session end. cleanupTransientState calls this.
 *
 * A .json state file is removed only when all of these hold:
 * - it is older than its threshold: STATE_MAX_AGE_MS, or ORPHAN_AGE_MS for a `*-session-<id>.json` file;
 * - it is not work-context.json or plan-attest.json (a user preference and the attestation registry);
 * - it is not active: its `active` field is not true, and a skill-active-state.json has no live skill slot;
 * - its owner is gone:
 *   - a file that names a session (in its name, or in `session_id`) is removed only when that session is gone;
 *   - a mode state file that names no session is removed only when its `active` field is exactly false.
 *
 * Checkpoint files (`checkpoints/checkpoint-*.json`) are removed after ORPHAN_AGE_MS only when the session they
 * name is gone. Wisdom exports and every other file in checkpoints/ are kept.
 *
 * A session is alive when its session-started.json was written within LIFE_WINDOW_MS, or when the transcript that
 * the marker names (`transcript_path`) changed within LIFE_WINDOW_MS. A session with a marker that is older than
 * LIFE_WINDOW_MS and names no transcript is unknown. A session with no marker in the state directory or in the main
 * repository's state directory is unknown too. Unknown keeps the file.
 *
 * Everything else stays: non-JSON files (SQLite databases, lock files), unparseable files, foreign files,
 * symlinked directories, and files whose session cannot be determined.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_MAX_AGE_MS = 7 * DAY_MS;
const ORPHAN_AGE_MS = DAY_MS;
const LIFE_WINDOW_MS = DAY_MS;
const SESSION_STARTED_MARKER_FILE = 'session-started.json';
const SESSION_NAME_PATTERN = /-session-([a-zA-Z0-9_-]+)\.json$/;
const CHECKPOINT_FILE_PATTERN = /^checkpoint-.+\.json$/;
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const KEPT_STATE_FILES: ReadonlySet<string> = new Set(['work-context.json', 'plan-attest.json']);

type Liveness = 'alive' | 'gone' | 'unknown';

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

/**
 * The state directory of the main repository when `stateDir` belongs to a linked worktree, else undefined.
 * `stateDir` is `<worktree>/.omc/state`.
 */
function mainRepoStateDir(stateDir: string): string | undefined {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(path.dirname(stateDir)),
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    if (path.basename(commonDir) !== '.git') return undefined;
    const mainStateDir = path.join(path.dirname(commonDir), '.omc', 'state');
    return mainStateDir === stateDir ? undefined : mainStateDir;
  } catch {
    return undefined;
  }
}

function sessionRoots(stateDir: string): string[] {
  const mainStateDir = mainRepoStateDir(stateDir);
  return mainStateDir === undefined ? [stateDir] : [stateDir, mainStateDir];
}

function sessionLiveness(roots: readonly string[], sessionId: string, now: number): Liveness {
  const markerPath = roots
    .map((root) => path.join(root, 'sessions', sessionId, SESSION_STARTED_MARKER_FILE))
    .find((candidate) => fs.existsSync(candidate));
  if (markerPath === undefined) return 'unknown';
  if (changedWithin(markerPath, now)) return 'alive';
  const transcript = readJsonObject(markerPath)?.transcript_path;
  if (typeof transcript !== 'string' || transcript.length === 0) return 'unknown';
  return changedWithin(transcript, now) ? 'alive' : 'gone';
}

/** The session a state file names: the id in its name, else its session_id field, if that is a safe id. */
function sessionOf(file: string, body: Record<string, any>): string | undefined {
  const named = SESSION_NAME_PATTERN.exec(file)?.[1];
  const id = named ?? (typeof body.session_id === 'string' ? body.session_id : undefined);
  return id !== undefined && SAFE_SESSION_ID_PATTERN.test(id) ? id : undefined;
}

/** The v2 skill ledger has no top-level `active`: a workflow slot without `completed_at` is live, and so is an active support skill. */
function hasLiveSkillSlot(state: Record<string, any>): boolean {
  const slots = Object.values(state.active_skills ?? {}) as Array<{ completed_at?: string | null } | null>;
  return slots.some((slot) => !!slot && !slot.completed_at) || state.support_skill?.active === true;
}

/**
 * Removes stale state files from `stateDir` (the `.omc/state` directory) and returns how many it removed.
 * `modeStateFiles` names the mode state files, which may be removed without a session when inactive.
 */
export function sweepStaleSessionState(stateDir: string, modeStateFiles: ReadonlySet<string>, now: number = Date.now()): number {
  let files: string[];
  try {
    files = fs.readdirSync(stateDir);
  } catch {
    return 0;
  }

  const roots = sessionRoots(stateDir);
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
      if (body === undefined) continue;
      if (body.active === true || (file === 'skill-active-state.json' && hasLiveSkillSlot(body))) continue;

      const sessionId = sessionOf(file, body);
      const gone = sessionId === undefined
        ? modeStateFiles.has(file) && body.active === false
        : sessionLiveness(roots, sessionId, now) === 'gone';
      if (!gone) continue;

      fs.unlinkSync(filePath);
      removed++;
    } catch {
      // The file vanished or cannot be removed; leave it.
    }
  }
  return removed;
}

/**
 * Removes `checkpoints/checkpoint-*.json` files in `stateDir` that are older than ORPHAN_AGE_MS and name a session
 * that is gone. A symlinked checkpoints directory is skipped, and so is any symlinked entry.
 * Returns how many files it removed.
 */
export function sweepStaleCheckpoints(stateDir: string, now: number = Date.now()): number {
  const checkpointsDir = path.join(stateDir, 'checkpoints');
  let files: string[];
  try {
    if (!fs.lstatSync(checkpointsDir).isDirectory()) return 0;
    files = fs.readdirSync(checkpointsDir);
  } catch {
    return 0;
  }

  const roots = sessionRoots(stateDir);
  let removed = 0;
  for (const file of files) {
    if (!CHECKPOINT_FILE_PATTERN.test(file)) continue;
    const filePath = path.join(checkpointsDir, file);
    try {
      const stats = fs.lstatSync(filePath);
      if (!stats.isFile() || now - stats.mtimeMs < ORPHAN_AGE_MS) continue;

      const body = readJsonObject(filePath);
      const sessionId = typeof body?.session_id === 'string' && SAFE_SESSION_ID_PATTERN.test(body.session_id)
        ? body.session_id
        : undefined;
      if (sessionId === undefined || sessionLiveness(roots, sessionId, now) !== 'gone') continue;

      fs.unlinkSync(filePath);
      removed++;
    } catch {
      // The file vanished or cannot be removed; leave it.
    }
  }
  return removed;
}
