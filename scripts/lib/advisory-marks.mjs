/**
 * Once-per-session marks of the PostToolUse advisories (post-tool-verifier.mjs) and the flags of the agent reminder.
 *
 * Each mark is one file, created with the 'wx' flag. The create is atomic: of several hook processes that claim the same
 * mark, exactly one gets it and shows the advisory. No lock and no child process is involved. File names are digests, so a
 * session id or an agent id cannot leave the marks directory; the file body keeps the key, which the session-start clear reads.
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'fs';
import { createHash } from 'crypto';
import { dirname, join } from 'path';

const MARKS_DIR = '.session-advisories';
// The reminder keeps its mark across a compact or clear, so it stays once per session.
const KEPT_ON_CLEAR = new Set(['agent-reminder']);

const digest = (value) => createHash('sha256').update(value).digest('hex');

function sessionDirOf(configDir, sessionId) {
  return join(configDir, MARKS_DIR, digest(sessionId));
}

function flagPathOf(configDir, sessionId, name) {
  return join(sessionDirOf(configDir, sessionId), 'flags', `${digest(name)}.json`);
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
  const scope = agentId ? join('agents', digest(agentId)) : 'main';
  return createMarkFile(join(sessionDirOf(configDir, sessionId), scope, `${digest(key)}.json`), { agent: agentId || null, key });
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

function markKeyOf(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8')).key;
  } catch {
    return undefined;
  }
}

/**
 * Clears the main session's advisory marks after a compact or clear start, except the kept keys. Subagent marks and the flags
 * stay. A missing directory is not an error.
 */
export function clearMainSessionMarks(configDir, sessionId) {
  const main = join(sessionDirOf(configDir, sessionId), 'main');
  let names;
  try {
    names = readdirSync(main);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    const path = join(main, name);
    if (KEPT_ON_CLEAR.has(markKeyOf(path))) continue;
    rmSync(path, { force: true });
  }
}
