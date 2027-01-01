/**
 * Once-per-session marks of the PostToolUse advisories (post-tool-verifier.mjs) and the flags of the agent reminder.
 *
 * Each mark is one file, created with the 'wx' flag. The create is atomic: of several hook processes that claim the same
 * mark, exactly one gets it and shows the advisory. No lock and no child process is involved.
 *
 * Layout: <config>/.session-advisories/<digest of session id>/ holds its files flat. A mark is m-<digest of agent and key>.json
 * (the agent is null for the main session), a session flag is f-<digest of name>.json. File names are digests, so a session id,
 * an agent id or a key cannot leave the directory; the body keeps the agent and the key, which the session-start clear reads.
 *
 * Retention: sweepSessionAdvisories() removes the session directories not written for 30 days, at most once a day, at session start.
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, writeSync } from 'fs';
import { createHash } from 'crypto';
import { dirname, join } from 'path';
import { writeRegularFile } from './regular-file.mjs';

const MARKS_DIR = '.session-advisories';
const SWEPT_MARKER = '.swept';
const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_ADVISORIES_RETENTION_MS = 30 * DAY_MS;
// The reminder keeps its mark across a compact or clear, so it stays once per session.
const KEPT_ON_CLEAR = new Set(['agent-reminder']);

const digest = (value) => createHash('sha256').update(value).digest('hex');

function sessionDirOf(configDir, sessionId) {
  return join(configDir, MARKS_DIR, digest(sessionId));
}

function markPathOf(configDir, sessionId, agentId, key) {
  return join(sessionDirOf(configDir, sessionId), `m-${digest(JSON.stringify([agentId || '', key]))}.json`);
}

function flagPathOf(configDir, sessionId, name) {
  return join(sessionDirOf(configDir, sessionId), `f-${digest(name)}.json`);
}

// True when this call created the file, false when it existed already. Any other error is thrown to the caller.
function createMarkFile(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  let fd;
  try {
    fd = openSync(path, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeSync(fd, JSON.stringify(body));
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Claims the advisory `key` for the session, or for one subagent when agentId is set. True: this call shows it. */
export function claimAdvisoryMark(configDir, sessionId, agentId, key) {
  return createMarkFile(markPathOf(configDir, sessionId, agentId, key), { agent: agentId || null, key });
}

/** True when the advisory `key` is already claimed for the session. Only checks: creates nothing, and false when the session id is empty or the mark cannot be read. */
export function advisoryMarkClaimed(configDir, sessionId, agentId, key) {
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  try {
    return existsSync(markPathOf(configDir, sessionId, agentId, key));
  } catch {
    return false;
  }
}

/** Sets a session flag such as 'delegated'. True when this call set it. */
export function setSessionFlag(configDir, sessionId, name) {
  return createMarkFile(flagPathOf(configDir, sessionId, name), { flag: name });
}

export function hasSessionFlag(configDir, sessionId, name) {
  return existsSync(flagPathOf(configDir, sessionId, name));
}

/** Removes the marks and flags of a session that left the statistics. */
export function removeSessionMarks(configDir, sessionId) {
  rmSync(sessionDirOf(configDir, sessionId), { recursive: true, force: true });
}

function readMarkBody(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return undefined;
  }
}

/**
 * Clears the main session's advisory marks after a compact or clear start, except the kept keys. Subagent marks and the flags
 * stay. A missing directory is not an error.
 */
export function clearMainSessionMarks(configDir, sessionId) {
  const dir = sessionDirOf(configDir, sessionId);
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith('m-')) continue;
    const path = join(dir, name);
    const body = readMarkBody(path);
    if (body?.agent) continue;
    if (KEPT_ON_CLEAR.has(body?.key)) continue;
    rmSync(path, { force: true });
  }
}

/**
 * Removes the session directories not written for SESSION_ADVISORIES_RETENTION_MS, at most once a day. The current session is never
 * removed. A directory's mtime moves when a mark or a flag is created in it, so it is the time the session was last written.
 * Returns the number of directories removed; 0 when the marks directory is missing, a sweep ran within the day, or anything fails.
 * Links are never followed: a link in place of a session directory is left alone.
 */
export function sweepSessionAdvisories(configDir, currentSessionId, now = Date.now()) {
  try {
    const root = join(configDir, MARKS_DIR);
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat || !rootStat.isDirectory()) return 0;

    const marker = join(root, SWEPT_MARKER);
    const mark = lstatSync(marker, { throwIfNoEntry: false });
    if (mark?.isFile() && now - mark.mtimeMs < DAY_MS) return 0;
    if (mark && !mark.isFile()) unlinkSync(marker);
    writeRegularFile(marker, `${now}\n`);

    const current = typeof currentSessionId === 'string' && currentSessionId !== '' ? digest(currentSessionId) : '';
    let removed = 0;
    for (const name of readdirSync(root)) {
      if (name.startsWith('.') || name === current) continue;
      const path = join(root, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isDirectory() || now - stat.mtimeMs <= SESSION_ADVISORIES_RETENTION_MS) continue;
        rmSync(path, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Removed or in use by another process: the next day's sweep tries again.
      }
    }
    return removed;
  } catch {
    return 0;
  }
}
