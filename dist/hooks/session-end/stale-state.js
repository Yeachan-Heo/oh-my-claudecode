/**
 * Removes stale files from the OMC state directory at session end. cleanupTransientState calls this.
 *
 * A .json state file is removed only when all of these hold:
 * - it is older than its threshold: STATE_MAX_AGE_MS, or ORPHAN_AGE_MS for a `*-session-<id>.json` file;
 * - it is not work-context.json or plan-attest.json;
 * - it is not active: its `active` field is not true, and a skill-active-state.json has no live skill slot;
 * - its owner is gone. A file names its session in its file name (`*-session-<id>.json`) or in `session_id`.
 *   Such a file is removed only when that session is gone. A file that names no session is removed only when
 *   it is a mode state file and its `active` field is exactly false. A file whose session id is unsafe is kept.
 *
 * A session is gone when either:
 * - its session-started.json marker is missing and `.omc/sessions/<id>.json` exists (SessionEnd writes that
 *   record, and so does the start reconciliation of abandoned sessions), or
 * - its marker is older than LIFE_WINDOW_MS and the transcript the marker names (`transcript_path`) is older too.
 * A session is alive when its marker or its transcript changed within LIFE_WINDOW_MS. A session with no marker
 * and no ended record is unknown, and its files stay. So is a session whose old marker names no transcript.
 * The marker and the ended record are looked up in the state directory and, for a linked worktree, in the main
 * repository's `.omc` directory.
 *
 * Checkpoint files (`checkpoints/checkpoint-*.json`) are removed after ORPHAN_AGE_MS only when the session they
 * name is gone. Wisdom exports and every other file in checkpoints/ are kept. A symlinked checkpoints directory
 * is skipped.
 *
 * Everything else stays: non-JSON files (SQLite databases, lock files), unparseable files, and foreign files.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
const DAY_MS = 24 * 60 * 60 * 1000;
const STATE_MAX_AGE_MS = 7 * DAY_MS;
const ORPHAN_AGE_MS = DAY_MS;
const LIFE_WINDOW_MS = DAY_MS;
const SESSION_STARTED_MARKER_FILE = 'session-started.json';
const SESSION_NAME_PATTERN = /-session-([a-zA-Z0-9_-]+)\.json$/;
const CHECKPOINT_FILE_PATTERN = /^checkpoint-.+\.json$/;
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const KEPT_STATE_FILES = new Set(['work-context.json', 'plan-attest.json']);
function readJsonObject(filePath) {
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
function changedWithin(filePath, now) {
    try {
        return now - fs.statSync(filePath).mtimeMs < LIFE_WINDOW_MS;
    }
    catch {
        return false;
    }
}
/**
 * The state directory of the main repository when `stateDir` belongs to a linked worktree, else undefined.
 * `stateDir` is `<worktree>/.omc/state`.
 */
function mainRepoStateDir(stateDir) {
    try {
        const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
            cwd: path.dirname(path.dirname(stateDir)),
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 5000,
            windowsHide: true,
        }).trim();
        if (path.basename(commonDir) !== '.git')
            return undefined;
        const mainStateDir = path.join(getOmcRoot(path.dirname(commonDir)), 'state');
        return mainStateDir === stateDir ? undefined : mainStateDir;
    }
    catch {
        return undefined;
    }
}
function sessionRoots(stateDir) {
    const mainStateDir = mainRepoStateDir(stateDir);
    return mainStateDir === undefined ? [stateDir] : [stateDir, mainStateDir];
}
/** Epoch ms of a time field of a JSON record, or of the file mtime when the field is missing or unreadable. */
function timeOf(filePath, field) {
    const parsed = Date.parse(String(readJsonObject(filePath)?.[field] ?? ''));
    if (!Number.isNaN(parsed))
        return parsed;
    try {
        return fs.statSync(filePath).mtimeMs;
    }
    catch {
        return undefined;
    }
}
/**
 * True when the session-started marker was written after the session-end record, or when that cannot be told.
 * A marker written after the end belongs to a session resumed under the same id.
 */
function markerStartedAfterSessionEnd(markerPath, endedPath) {
    const started = timeOf(markerPath, 'started_at');
    const ended = timeOf(endedPath, 'ended_at');
    return started === undefined || ended === undefined || started > ended;
}
function sessionLiveness(roots, sessionId, now) {
    const markerPath = roots
        .map((root) => path.join(root, 'sessions', sessionId, SESSION_STARTED_MARKER_FILE))
        .find((candidate) => fs.existsSync(candidate));
    // SessionEnd removes the marker and writes .omc/sessions/<id>.json. The start reconciliation of abandoned
    // sessions writes the same record. A session with no record and no marker is unknown.
    const endedPath = roots
        .map((root) => path.join(path.dirname(root), 'sessions', `${sessionId}.json`))
        .find((candidate) => fs.existsSync(candidate));
    if (markerPath === undefined)
        return endedPath === undefined ? 'unknown' : 'gone';
    if (endedPath !== undefined) {
        return markerStartedAfterSessionEnd(markerPath, endedPath) ? 'alive' : 'gone';
    }
    if (changedWithin(markerPath, now))
        return 'alive';
    const transcript = readJsonObject(markerPath)?.transcript_path;
    if (typeof transcript !== 'string' || transcript.length === 0)
        return 'unknown';
    return changedWithin(transcript, now) ? 'alive' : 'gone';
}
/** The v2 skill ledger has no top-level `active`: a workflow slot without `completed_at` is live, and so is an active support skill. */
function hasLiveSkillSlot(state) {
    const slots = Object.values(state.active_skills ?? {});
    return slots.some((slot) => !!slot && !slot.completed_at) || state.support_skill?.active === true;
}
/**
 * Removes stale state files from `stateDir` (the `.omc/state` directory) and returns how many it removed.
 * `modeStateFiles` names the mode state files, which may be removed without a session when inactive.
 */
export function sweepStaleSessionState(stateDir, modeStateFiles, now = Date.now()) {
    let files;
    try {
        files = fs.readdirSync(stateDir);
    }
    catch {
        return 0;
    }
    const roots = sessionRoots(stateDir);
    let removed = 0;
    for (const file of files) {
        if (!file.endsWith('.json') || KEPT_STATE_FILES.has(file))
            continue;
        const filePath = path.join(stateDir, file);
        try {
            const stats = fs.statSync(filePath);
            if (!stats.isFile())
                continue;
            const threshold = SESSION_NAME_PATTERN.test(file) ? ORPHAN_AGE_MS : STATE_MAX_AGE_MS;
            if (now - stats.mtimeMs < threshold)
                continue;
            const body = readJsonObject(filePath);
            if (body === undefined)
                continue;
            if (body.active === true || (file === 'skill-active-state.json' && hasLiveSkillSlot(body)))
                continue;
            const named = SESSION_NAME_PATTERN.exec(file)?.[1] ?? (typeof body.session_id === 'string' ? body.session_id : undefined);
            if (named !== undefined && !SAFE_SESSION_ID_PATTERN.test(named))
                continue;
            const gone = named === undefined
                ? modeStateFiles.has(file) && body.active === false
                : sessionLiveness(roots, named, now) === 'gone';
            if (!gone)
                continue;
            fs.unlinkSync(filePath);
            removed++;
        }
        catch {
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
export function sweepStaleCheckpoints(stateDir, now = Date.now()) {
    const checkpointsDir = path.join(stateDir, 'checkpoints');
    let files;
    try {
        if (!fs.lstatSync(checkpointsDir).isDirectory())
            return 0;
        files = fs.readdirSync(checkpointsDir);
    }
    catch {
        return 0;
    }
    const roots = sessionRoots(stateDir);
    let removed = 0;
    for (const file of files) {
        if (!CHECKPOINT_FILE_PATTERN.test(file))
            continue;
        const filePath = path.join(checkpointsDir, file);
        try {
            const stats = fs.lstatSync(filePath);
            if (!stats.isFile() || now - stats.mtimeMs < ORPHAN_AGE_MS)
                continue;
            const body = readJsonObject(filePath);
            const sessionId = typeof body?.session_id === 'string' && SAFE_SESSION_ID_PATTERN.test(body.session_id)
                ? body.session_id
                : undefined;
            if (sessionId === undefined || sessionLiveness(roots, sessionId, now) !== 'gone')
                continue;
            fs.unlinkSync(filePath);
            removed++;
        }
        catch {
            // The file vanished or cannot be removed; leave it.
        }
    }
    return removed;
}
