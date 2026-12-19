/**
 * Time envelope for the user prompt hook (opt-in: OMC_TIME_ENVELOPE=1, see keyword-detector.mjs).
 *
 * One line per user turn: the local weekday, date, time and zone, and, from the second prompt of a
 * session on, the time since the previous prompt (+30s, +4m, +2h, +3d). The zone is OMC_USER_TIMEZONE
 * (an IANA name); without it, or when the name is not a zone, the host zone is used.
 *
 * The last prompt time of a session is kept in <omcRoot>/state/time-envelope/<session_id>.json.
 */
import { join } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { readRegularFile } from './regular-file.mjs';

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The IANA zone name, or the host zone when the name is missing or not a zone. Never throws. */
export function resolveTimeZone(name) {
  const requested = typeof name === 'string' ? name.trim() : '';
  if (requested) {
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: requested });
      return requested;
    } catch { /* not a zone name: the host zone applies */ }
  }
  return new Intl.DateTimeFormat('en-GB').resolvedOptions().timeZone || 'UTC';
}

function formatElapsed(ms) {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * The envelope line for a prompt at `now` (epoch ms). `previousMs` is the previous prompt of the
 * session; without it, or when it is in the future, the line has no elapsed suffix.
 */
export function formatTimeEnvelope({ now, timeZone, previousMs }) {
  const zone = resolveTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(now);
  const field = (type) => parts.find(part => part.type === type)?.value ?? '';
  const line = `[time] ${field('weekday')} ${field('year')}-${field('month')}-${field('day')} `
    + `${field('hour')}:${field('minute')}:${field('second')} ${field('timeZoneName')} (${zone})`;
  if (typeof previousMs !== 'number' || !Number.isFinite(previousMs) || previousMs > now) return line;
  return `${line} +${formatElapsed(now - previousMs)}`;
}

/** The state file of a session's last prompt, or null when the session id is not a plain name. */
export function timeEnvelopeFile(omcRoot, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  return join(omcRoot, 'state', 'time-envelope', `${sessionId}.json`);
}

/** The epoch ms of the last prompt in the file, or null when the file is missing or unreadable. */
export function readPromptMs(file) {
  try {
    const { atMs } = JSON.parse(readRegularFile(file));
    return typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : null;
  } catch {
    return null;
  }
}

/** Records the prompt time. A failed write is ignored: the next line then has no elapsed suffix. */
export function writePromptMs(file, ms) {
  try {
    atomicWriteFileSync(file, JSON.stringify({ atMs: ms }));
  } catch { /* the hook never fails on its state */ }
}
