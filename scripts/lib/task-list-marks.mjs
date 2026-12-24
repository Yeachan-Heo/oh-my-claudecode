/* global process */
// Marks of a session, kept by the task-list Stop reminder: <log dir>/marks/<session_id>.json, and claim files
// <session_id>.sub.<key>. They sit beside the lists, not inside the session directory of the lists, so the merge of that directory never
// sees them. Every function is fail-open: it returns {}, false or true and never throws.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { LISTS_MAX_AGE_MS, taskListLogDir, withFileLock } from './jev-task-list.mjs';

const SESSION_ID = /^(?!\.)[A-Za-z0-9._-]{1,200}$/; // the session id pattern of the task lists (jev-task-list.mjs)
const KEY = /^[A-Za-z0-9_-]{1,100}$/;
const SWEEP_EVERY_MS = 3600 * 1000;
const SWEEP_MARKER = '.sweep';

const marksDir = (env) => join(taskListLogDir(env), 'marks');
const marksPath = (sessionId, env) => (typeof sessionId === 'string' && SESSION_ID.test(sessionId) ? join(marksDir(env), `${sessionId}.json`) : null);

// Removes the marks files idle for LISTS_MAX_AGE_MS, at most once an hour. Hidden names (the sweep marker, temporary files) are never removed.
function sweepMarks(env, now) {
  try {
    const dir = marksDir(env);
    const marker = join(dir, SWEEP_MARKER);
    if (existsSync(marker) && now - statSync(marker).mtimeMs < SWEEP_EVERY_MS) return;
    writeFileSync(marker, '');
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.')) continue;
      try {
        const path = join(dir, name);
        if (now - statSync(path).mtimeMs > LISTS_MAX_AGE_MS) rmSync(path, { force: true });
      } catch { /* gone or busy: next */ }
    }
  } catch { /* cleanup never breaks the hook */ }
}

// The marks of one session as they are saved; {} when there are none or the file is not a JSON object.
export function readMarks(sessionId, env = process.env) {
  try {
    const path = marksPath(sessionId, env);
    if (!path || !existsSync(path)) return {};
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// Changes the marks of one session: fn gets the saved marks and returns the new ones, which are written atomically under the lock of the
// file. true only when fn returned an object and it was written; false when fn threw, the lock was not taken or the write failed.
export function updateMarks(sessionId, env = process.env, fn) {
  try {
    const path = marksPath(sessionId, env);
    if (!path) return false;
    mkdirSync(marksDir(env), { recursive: true });
    sweepMarks(env, Date.now());
    let saved = false;
    const locked = withFileLock(path, () => {
      const next = fn(readMarks(sessionId, env));
      if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('marks must be an object');
      atomicWriteFileSync(path, JSON.stringify(next));
      saved = true;
    }, env);
    return locked && saved;
  } catch {
    return false;
  }
}

// Claims the subagent reminder of one key in a session: the file is created exclusively, so the first caller gets true and every later one false.
export function claimSubagentReminder(sessionId, key, env = process.env) {
  try {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof key !== 'string' || !KEY.test(key)) return false;
    mkdirSync(marksDir(env), { recursive: true });
    closeSync(openSync(join(marksDir(env), `${sessionId}.sub.${key}`), 'wx', 0o600));
    return true;
  } catch {
    return false;
  }
}
