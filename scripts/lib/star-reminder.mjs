/**
 * One-time GitHub star request (ESM).
 *
 * The SessionStart hook reads the state here and shows the request at most once per install.
 * The GitHub check runs in a detached child (see session-start.mjs), so the hook never waits on the network.
 * Repository constants mirror REPO_OWNER and REPO_NAME in src/features/auto-update.ts.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';

const REPO_OWNER = 'Yeachan-Heo';
const REPO_NAME = 'oh-my-claudecode';
const REPO_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;

export const STAR_REMINDER_RECHECK_MS = 30 * 24 * 60 * 60 * 1000;
/** After an unknown result (no gh, no login, no network): the next check is due in a day, not in 30 days. */
export const STAR_REMINDER_RETRY_MS = 24 * 60 * 60 * 1000;
export const STAR_REMINDER_GH_TIMEOUT_MS = 10_000;
export const STAR_REMINDER_MESSAGE = `[OMC] If oh-my-claudecode is useful to you, a star on GitHub helps others find it: ${REPO_URL}`;

const NOT_STARRED_PATTERN = /http[\s/]?404\b/i;

export function starReminderStatePath() {
  return getGlobalOmcStatePath('star-reminder.json');
}

/** Reads the state; a missing or unreadable file yields the defaults. */
export function readStarReminderState() {
  const defaults = { checkedAt: null, starred: null, shownAt: null, retryAt: null };
  try {
    const parsed = JSON.parse(readFileSync(starReminderStatePath(), 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return defaults;
    return {
      checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : null,
      starred: typeof parsed.starred === 'boolean' ? parsed.starred : null,
      shownAt: typeof parsed.shownAt === 'string' ? parsed.shownAt : null,
      retryAt: typeof parsed.retryAt === 'string' ? parsed.retryAt : null,
    };
  } catch {
    return defaults;
  }
}

/** Writes the state through a temp file and rename, so a reader never sees a partial file. */
export function writeStarReminderState(state) {
  atomicWriteFileSync(starReminderStatePath(), `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * True when a GitHub check is due: not yet starred, not yet shown, past any retry time, and the last definite check is
 * missing or 30 days old.
 */
export function starReminderNeedsCheck(state, nowMs) {
  if (state.starred === true || state.shownAt) return false;
  if (state.retryAt && nowMs < Date.parse(state.retryAt)) return false;
  if (!state.checkedAt) return true;
  const checkedMs = Date.parse(state.checkedAt);
  if (Number.isNaN(checkedMs)) return true;
  return nowMs - checkedMs >= STAR_REMINDER_RECHECK_MS;
}

/**
 * Maps a `gh api` result to starred state: exit 0 is starred, exit non-zero with HTTP 404 on stderr is not starred,
 * and anything else (no gh, no login, network) is unknown and shows nothing.
 */
export function starredFromGhResult(result) {
  if (!result || result.error) return null;
  if (result.status === 0) return true;
  if (typeof result.status === 'number' && NOT_STARRED_PATTERN.test(String(result.stderr ?? ''))) return false;
  return null;
}

/** Asks gh whether the signed-in user starred the repository. Blocking: call only from the detached check child. */
export function checkStarredOnGitHub() {
  const result = spawnSync('gh', ['api', `user/starred/${REPO_OWNER}/${REPO_NAME}`], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: STAR_REMINDER_GH_TIMEOUT_MS,
    windowsHide: true,
  });
  return starredFromGhResult(result);
}

/**
 * Runs the check and stores the result. Re-reads the state before writing so a concurrent markStarReminderShown
 * is kept. A definite answer starts the 30-day window; an unknown one only sets the retry time, so a fixed network or
 * a `gh auth login` is picked up within a day. Returns the stored state.
 */
export function refreshStarReminderState(nowMs) {
  const current = readStarReminderState();
  if (current.shownAt || current.starred === true) return current;
  const starred = checkStarredOnGitHub();
  const latest = readStarReminderState();
  const next =
    starred === null
      ? { ...latest, starred, retryAt: new Date(nowMs + STAR_REMINDER_RETRY_MS).toISOString() }
      : { ...latest, starred, checkedAt: new Date(nowMs).toISOString(), retryAt: null };
  writeStarReminderState(next);
  return next;
}

/** Clears the last check and the retry time, so the next session start checks again. Keeps the other fields. */
export function resetStarReminderCheck() {
  writeStarReminderState({ ...readStarReminderState(), checkedAt: null, retryAt: null });
}

/** Records that the request was shown. Keeps the other fields. */
export function markStarReminderShown(nowMs) {
  writeStarReminderState({ ...readStarReminderState(), shownAt: new Date(nowMs).toISOString() });
}
