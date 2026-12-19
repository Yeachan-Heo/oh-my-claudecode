'use strict';
// Batch ledger: one directory per task under the provider state directory (<state>/batch/<task-id>/). Records are JSON,
// written through a temporary file and a rename, mode 0600, in directories mode 0700. Each task has a lock file that
// records the pid and host of its holder. A lock from this host whose pid no longer exists is taken over; a lock from
// another host is never taken over, because its holder cannot be checked from here.

const { randomBytes } = require('node:crypto');
const { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { hostname } = require('node:os');
const { join } = require('node:path');
const { statePath } = require('./profile.cjs');
const { BatchError } = require('./batch-plan.cjs');
const { EXIT } = require('./vocab.cjs');

const TASK_ID_RE = /^[0-9a-f]{16}$/;
const RECORD = 'task.json';
const LOCK = 'lock';

const batchRoot = (profile, env) => statePath(profile, env, 'batch');

function taskDir(root, taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) throw new BatchError(EXIT.CONFIG, `not a task id: ${taskId}`);
  return join(root, taskId);
}

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function writeRecord(dir, record) {
  const path = join(dir, RECORD);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

function readRecord(dir) {
  const path = join(dir, RECORD);
  if (!existsSync(path)) throw new BatchError(EXIT.CONFIG, `no such task: ${dir.split(/[\\/]/).pop()}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function listTaskIds(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && TASK_ID_RE.test(entry.name) && existsSync(join(root, entry.name, RECORD)))
    .map((entry) => entry.name);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// A lock written in full names its holder. An empty or unreadable lock is a holder that died between create and write;
// it counts as an orphan once it is older than EMPTY_LOCK_STALE_MS (a live holder writes it within microseconds).
const EMPTY_LOCK_STALE_MS = 5000;

function parseHolder(raw) {
  try {
    const holder = JSON.parse(raw);
    return holder !== null && typeof holder === 'object' ? holder : null;
  } catch {
    return null;
  }
}

// The lock's content as read now, and whether it is an orphan. A vanished lock reads as { gone: true }.
function lockState(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { gone: true };
    throw error;
  }
  const holder = parseHolder(raw);
  if (holder === null) return { raw, orphan: Date.now() - statSync(file).mtimeMs > EMPTY_LOCK_STALE_MS };
  return { raw, orphan: holder.host === hostname() && Number.isInteger(holder.pid) && !alive(holder.pid) };
}

// options.beforeTakeover: a test seam, called after an orphan lock is read and before it is moved aside.
function takeLock(dir, options = {}) {
  const file = join(dir, LOCK);
  const busy = new BatchError(EXIT.FAILURE, `task is busy: another command holds its lock (${file})`);
  const body = `${JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      writeFileSync(fd, body);
      closeSync(fd);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const state = lockState(file);
      if (state.gone) continue;
      if (!state.orphan) throw busy;
      options.beforeTakeover?.();
      // Takeover by rename: one process can move this lock file. The loser sees ENOENT and tries the create again.
      const stale = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.stale`;
      try {
        renameSync(file, stale);
      } catch (renameError) {
        if (renameError.code === 'ENOENT') continue;
        throw renameError;
      }
      if (readFileSync(stale, 'utf8') !== state.raw) {
        // The lock changed between the check and the rename: it was live, so nothing is taken over.
        throw new BatchError(EXIT.FAILURE, `${busy.message}; the lock changed during takeover, remove ${stale} if no command runs`);
      }
      rmSync(stale, { force: true });
    }
  }
  throw busy;
}

// Runs fn while holding the task lock. The lock is released on every path.
async function withLock(dir, fn, options = {}) {
  if (!existsSync(join(dir, RECORD))) readRecord(dir);
  takeLock(dir, options);
  try {
    return await fn();
  } finally {
    rmSync(join(dir, LOCK), { force: true });
  }
}

module.exports = {
  batchRoot,
  ensurePrivateDir,
  listTaskIds,
  readRecord,
  rmTask: (dir) => rmSync(dir, { recursive: true, force: true }),
  taskDir,
  withLock,
  writeRecord,
};
