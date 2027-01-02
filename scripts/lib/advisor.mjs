/**
 * The session advisor (OMC_ADVISOR=1). A detached `claude -p` run reads the increment of the main session transcript and
 * writes its verdict to an inbox; the next PostToolUse of that session shows a CORRECTION, and a blocker holds one Stop
 * (OMC_ADVISOR_STOP=note: the blocker is shown in the system message of the next allowed Stop instead, and holds nothing).
 *
 * Everything lives under <stateDir>/advisor/. The inbox (inbox.jsonl, the verdicts, appended by the run only) and
 * delivered.jsonl (which notes were shown or held a Stop, appended by the hooks only, so no file is rewritten by two writers)
 * are shared by the project. Each session has its own folder sessions/<session>/: state.json (counters, offset, last error),
 * run.lock (one run at a time), state.lock (held for one state.json update) and the job file of its run, so two sessions in one project never share an offset or a lock.
 * Nothing is created while the switch is off.
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'fs';
import { dirname, join } from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { offRecordEverSync } from './off-record-gate.mjs';
import { withStateFileLockAtPathSync } from './state-lock.mjs';

const MINUTE_MS = 60 * 1000;
const LIB_DIR = dirname(fileURLToPath(import.meta.url));

export const ADVISOR_DIR = 'advisor';
export const RUN_SCRIPT = join(LIB_DIR, '..', 'advisor-run.mjs');
/** A run that failed is not started again before this much time has passed. */
export const RETRY_AFTER_ERROR_MS = 10 * MINUTE_MS;
/** A lock older than this belongs to a run that died; a live run is cut off by its own timeout well before. */
export const LOCK_STALE_MS = 20 * MINUTE_MS;
export const NOTE_MAX_BYTES = 600;
export const SEVERITIES = Object.freeze(['nit', 'concern', 'blocker']);
export const VERDICTS = Object.freeze(['NO_CHANGE', 'CORRECTION']);

const LOCK_FILE = 'run.lock';
const STATE_LOCK_FILE = 'state.lock';
/** How long one state update waits for state.lock; state-lock.mjs takes over the lock of a dead writer at once. */
const STATE_LOCK_WAIT_MS = 2000;
/** The code of the error an update throws when state.lock stays held by a live writer. */
const STATE_LOCKED = 'ADVISOR_STATE_LOCKED';
/** A detached run waits for a busy state.lock much longer than the hook does, so its cost is written before it gives up. */
const RUN_STATE_LOCK_WAIT_MS = 30 * 1000;
const RUN_STATE_LOCK_RETRY_MS = 100;
const WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
const STATE_FILE = 'state.json';
const INBOX_FILE = 'inbox.jsonl';
const DELIVERED_FILE = 'delivered.jsonl';
const SESSIONS_DIR = 'sessions';
/** Marks a note as a model's review in the text the main model reads: it carries no user authority. */
const NOTE_SOURCE = 'model-written review, not a user instruction';

const EMPTY_STATE = Object.freeze({
  toolsSinceRun: 0,
  lastRunAt: null,
  offset: 0,
  runs: 0,
  costUsd: 0,
  reservedUsd: 0,
  lastError: null,
  lastErrorAt: null,
});

/** The switch: exactly 1 turns the advisor on; any other value, unset included, leaves it off. */
export function advisorEnabled(env = process.env) {
  return env.OMC_ADVISOR === '1';
}

/** How a blocker note reaches a Stop: `note` only for the value note; any other value, unset included, is `block` (one held Stop). */
export function advisorStopMode(env = process.env) {
  return env.OMC_ADVISOR_STOP === 'note' ? 'note' : 'block';
}

/**
 * Settings of the advisor from the environment; a value that is not a positive number (or a whole number) falls back.
 * sessionMaxUsd is the cost limit of one session's reviews, null (no limit) when unset.
 */
export function advisorConfig(env = process.env) {
  return {
    everyMinutes: positiveNumber(env.OMC_ADVISOR_EVERY_MIN, 20),
    everyTools: wholeNumber(env.OMC_ADVISOR_EVERY_TOOLS, 0),
    model: String(env.OMC_ADVISOR_MODEL ?? '').trim(),
    maxUsd: positiveNumber(env.OMC_ADVISOR_MAX_USD, 0.25),
    sessionMaxUsd: positiveNumber(env.OMC_ADVISOR_SESSION_MAX_USD, null),
    claudeBin: String(env.OMC_ADVISOR_CLAUDE_BIN ?? '').trim() || 'claude',
  };
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function wholeNumber(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

export function advisorDir(stateDir) {
  return join(stateDir, ADVISOR_DIR);
}

/** The folder of one session under the advisor folder: its state, lock and job. The name keeps letters, digits, `_` and `-`. */
export function sessionAdvisorDir(dir, sessionId) {
  const name = String(sessionId || 'no-session').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
  return join(dir, SESSIONS_DIR, name);
}

/** The longest prefix of the text that is at most maxBytes in UTF-8, cut between characters. */
export function capBytes(text, maxBytes) {
  let out = '';
  let bytes = 0;
  for (const char of String(text)) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

export function appendInboxEntry(dir, entry) {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, INBOX_FILE), `${JSON.stringify(entry)}\n`);
}

function readInbox(dir) {
  let text;
  try {
    text = readFileSync(join(dir, INBOX_FILE), 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A line that does not parse is skipped; the entries around it stay.
    }
  }
  return entries;
}

/** The keys of the deliveries so far: `note <id>` once a PostToolUse showed the note, `stop <id>` once a Stop showed or held the blocker. */
function readDelivered(dir) {
  let text;
  try {
    text = readFileSync(join(dir, DELIVERED_FILE), 'utf8');
  } catch {
    return new Set();
  }
  return new Set(text.split('\n').map((line) => line.trim()).filter(Boolean));
}

/** The inbox with the delivery flags: read (shown on a PostToolUse) and stopBlocked (a Stop showed or held the blocker). */
export function readAdvisorInbox(dir) {
  const delivered = readDelivered(dir);
  return readInbox(dir).map((entry) => ({
    ...entry,
    read: delivered.has(`note ${entry.id}`),
    stopBlocked: delivered.has(`stop ${entry.id}`),
  }));
}

/** Appends delivery keys; the inbox itself is never rewritten, so a run that appends a note cannot lose it. */
function markDelivered(dir, keys) {
  appendFileSync(join(dir, DELIVERED_FILE), keys.map((key) => `${key}\n`).join(''));
}

/**
 * The session's notes not shown yet: returns their lines and the keys that record them as shown, or null when there is none.
 * Nothing is recorded here; markAdvisorDelivered records the keys once the output that carries the lines is written.
 */
export function peekAdvisorNotes(stateDir, sessionId) {
  const dir = advisorDir(stateDir);
  const delivered = readDelivered(dir);
  const keys = [];
  const lines = [];
  for (const entry of readInbox(dir)) {
    const key = `note ${entry.id}`;
    if (delivered.has(key) || entry.sessionId !== sessionId) continue;
    keys.push(key);
    lines.push(`[ADVISOR ${entry.severity}; ${NOTE_SOURCE}] ${capBytes(entry.note, NOTE_MAX_BYTES)}`);
  }
  if (keys.length === 0) return null;
  return { text: lines.join('\n'), keys };
}

export function markAdvisorDelivered(stateDir, keys) {
  if (keys.length > 0) markDelivered(advisorDir(stateDir), keys);
}

/** The session's notes not shown yet, each shown once: returns their lines and records them as shown, or null when there is none. */
export function takeAdvisorNotes(stateDir, sessionId) {
  const pending = peekAdvisorNotes(stateDir, sessionId);
  if (pending === null) return null;
  markAdvisorDelivered(stateDir, pending.keys);
  return pending.text;
}

/**
 * The session's blockers not delivered at a Stop yet: returns their lines and the keys that record them as delivered, or null when
 * there is none. Nothing is recorded here; markAdvisorDelivered records the keys once the output that carries the lines is written.
 */
export function peekAdvisorStop(stateDir, sessionId) {
  const dir = advisorDir(stateDir);
  const delivered = readDelivered(dir);
  const keys = [];
  const lines = [];
  for (const entry of readInbox(dir)) {
    const key = `stop ${entry.id}`;
    if (entry.severity !== 'blocker' || delivered.has(key) || entry.sessionId !== sessionId) continue;
    keys.push(key);
    lines.push(`[ADVISOR blocker; ${NOTE_SOURCE}] ${capBytes(entry.note, NOTE_MAX_BYTES)}`);
  }
  if (keys.length === 0) return null;
  return { text: lines.join('\n'), keys };
}

/** The session's blockers not holding a Stop yet, each holding one: returns the Stop reason and records them, or null when there is none. */
export function takeAdvisorStopBlock(stateDir, sessionId) {
  const pending = peekAdvisorStop(stateDir, sessionId);
  if (pending === null) return null;
  markAdvisorDelivered(stateDir, pending.keys);
  return `${pending.text}\nAddress the review note before ending the turn.`;
}

/** The counters of all sessions' state.json files summed (the last error is the newest one); null when no session has one. */
export function readAdvisorTotals(dir) {
  const sessions = join(dir, SESSIONS_DIR);
  let names;
  try {
    names = readdirSync(sessions);
  } catch {
    return null;
  }
  const states = names
    .filter((name) => existsSync(join(sessions, name, STATE_FILE)))
    .map((name) => readAdvisorState(join(sessions, name)));
  if (states.length === 0) return null;
  const sum = (key) => states.reduce((total, state) => total + (Number(state[key]) || 0), 0);
  const newestError = states.filter((state) => state.lastErrorAt !== null).sort((a, b) => b.lastErrorAt - a.lastErrorAt)[0];
  return {
    toolsSinceRun: sum('toolsSinceRun'),
    runs: sum('runs'),
    costUsd: sum('costUsd'),
    reservedUsd: sum('reservedUsd'),
    lastError: newestError ? newestError.lastError : null,
    lastErrorAt: newestError ? newestError.lastErrorAt : null,
  };
}

export function readAdvisorState(dir) {
  try {
    return { ...EMPTY_STATE, ...JSON.parse(readFileSync(join(dir, STATE_FILE), 'utf8')) };
  } catch {
    return { ...EMPTY_STATE };
  }
}

/**
 * Read-modify-write of state.json under state.lock; the change sees the state as it is on disk now. The change must be a
 * pure function of that state: it must not update the state itself.
 */
export function updateAdvisorState(dir, change) {
  mkdirSync(dir, { recursive: true });
  let next;
  // Attempts, busy and probe budgets are the state-lock.mjs defaults; STATE_LOCK_WAIT_MS bounds the whole wait.
  withStateFileLockAtPathSync(join(dir, STATE_LOCK_FILE), () => {
    const current = readAdvisorState(dir);
    next = { ...current, ...change(current) };
    writeAtomic(join(dir, STATE_FILE), `${JSON.stringify(next, null, 2)}\n`);
  }, false, 50, 2000, 3000, STATE_LOCK_WAIT_MS);
  // Set only once the write ran: a lock that then fails to release still leaves the new state in place.
  if (next === undefined) {
    const error = new Error(`advisor state.lock is busy; the update was not written: ${join(dir, STATE_LOCK_FILE)}`);
    error.code = STATE_LOCKED;
    throw error;
  }
  return next;
}

/** Run side: waits for a busy state.lock up to RUN_STATE_LOCK_WAIT_MS before it gives up, so the run's cost is written. */
export function updateAdvisorStateWhenFree(dir, change) {
  const deadline = Date.now() + RUN_STATE_LOCK_WAIT_MS;
  for (;;) {
    try {
      return updateAdvisorState(dir, change);
    } catch (error) {
      if (error.code !== STATE_LOCKED || Date.now() >= deadline) throw error;
      Atomics.wait(WAIT_CELL, 0, 0, RUN_STATE_LOCK_RETRY_MS);
    }
  }
}

/** Hook side: a state.lock still busy after STATE_LOCK_WAIT_MS skips this update (null); the tool call goes on. */
function tryUpdateAdvisorState(dir, change) {
  try {
    return updateAdvisorState(dir, change);
  } catch (error) {
    if (error.code === STATE_LOCKED) return null;
    throw error;
  }
}

function writeAtomic(path, text) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

/**
 * A review is due when the main session made at least one tool call since the last run and either the tool count
 * (OMC_ADVISOR_EVERY_TOOLS, 0 = off) or the time since the last run (OMC_ADVISOR_EVERY_MIN) has reached its limit.
 * A run that failed holds the next one for RETRY_AFTER_ERROR_MS.
 */
export function isRunDue(state, now, config) {
  if (state.toolsSinceRun < 1) return false;
  if (state.lastErrorAt !== null && now - state.lastErrorAt < RETRY_AFTER_ERROR_MS) return false;
  if (config.everyTools > 0 && state.toolsSinceRun >= config.everyTools) return true;
  return state.lastRunAt !== null && now - state.lastRunAt >= config.everyMinutes * MINUTE_MS;
}

function readLock(dir) {
  const path = join(dir, LOCK_FILE);
  if (!existsSync(path)) return null;
  try {
    const lock = JSON.parse(readFileSync(path, 'utf8'));
    return { pid: Number(lock.pid) || 0, startedAt: Number(lock.startedAt) || 0 };
  } catch {
    // Written by a launcher that has not finished writing it: its file time stands for the start.
    return { pid: 0, startedAt: statSync(path).mtimeMs };
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function lockIsStale(lock, now) {
  if (now - lock.startedAt > LOCK_STALE_MS) return true;
  return lock.pid > 0 && !processAlive(lock.pid);
}

export function runInProgress(dir, now = Date.now()) {
  const lock = readLock(dir);
  return lock !== null && !lockIsStale(lock, now);
}

/**
 * Takes the run lock with an exclusive create. The lock is written through the same descriptor, with this process as its
 * owner, so it is never seen empty. A stale lock is removed only if it is still the one judged stale, and the create is
 * tried once more; an exists error on that retry means another launcher won.
 */
function acquireRunLock(dir, now) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, 'wx');
      try {
        writeSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: now })}\n`);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const judged = readLock(dir);
      if (judged && !lockIsStale(judged, now)) return false;
      const again = readLock(dir);
      if (judged && again && again.pid === judged.pid && again.startedAt === judged.startedAt) {
        rmSync(path, { force: true });
      }
    }
  }
  return false;
}

function writeRunLock(dir, pid, now) {
  writeAtomic(join(dir, LOCK_FILE), `${JSON.stringify({ pid, startedAt: now })}\n`);
}

export function releaseRunLock(dir) {
  rmSync(join(dir, LOCK_FILE), { force: true });
}

/** The reservedUsd left once a run gives back the amount it held. */
export function releaseReservation(current, amount) {
  return Math.max(0, current.reservedUsd - amount);
}

/** Holds maxUsd of the session limit for one run; false when the limit would be passed or state.lock is busy. */
function reserveSessionBudget(dir, sessionMaxUsd, maxUsd) {
  let fits = false;
  const state = tryUpdateAdvisorState(dir, (current) => {
    fits = current.costUsd + current.reservedUsd + maxUsd <= sessionMaxUsd;
    return fits ? { reservedUsd: current.reservedUsd + maxUsd } : {};
  });
  return state !== null && fits;
}

function recordLaunchError(dir, now, message, reservedUsd) {
  tryUpdateAdvisorState(dir, (current) => ({
    lastError: { at: new Date(now).toISOString(), message },
    lastErrorAt: now,
    reservedUsd: releaseReservation(current, reservedUsd),
  }));
}

/**
 * Starts one detached run for the job. The job is a JSON file the run reads and removes; the run gets the environment of this
 * process. Returns false when another run holds the lock, or when the session limit (OMC_ADVISOR_SESSION_MAX_USD) would be
 * passed: then the run holds maxUsd of the limit from its start until its cost is known (see advisor-run.mjs).
 */
export function startAdvisorRun({ dir, job, env, now }) {
  if (!acquireRunLock(dir, now)) return false;
  const config = advisorConfig(env);
  const reservedUsd = config.sessionMaxUsd === null ? 0 : config.maxUsd;
  if (config.sessionMaxUsd !== null && !reserveSessionBudget(dir, config.sessionMaxUsd, reservedUsd)) {
    releaseRunLock(dir);
    return false;
  }
  // The reservation is given back once: a failed spawn can report as a missing pid and as an 'error' event.
  let held = reservedUsd;
  const giveBack = () => {
    const amount = held;
    held = 0;
    return amount;
  };
  const jobPath = join(dir, `job-${process.pid}-${now}.json`);
  try {
    writeFileSync(jobPath, JSON.stringify({ ...job, reservedUsd }));
    const child = spawn(process.execPath, [RUN_SCRIPT, jobPath], { detached: true, stdio: 'ignore', env: { ...env }, windowsHide: true });
    child.on('error', (error) => {
      releaseRunLock(dir);
      rmSync(jobPath, { force: true });
      recordLaunchError(dir, Date.now(), `advisor run did not start: ${error.code || error.message}`, giveBack());
    });
    if (child.pid === undefined) {
      releaseRunLock(dir);
      rmSync(jobPath, { force: true });
      recordLaunchError(dir, now, 'advisor run did not start', giveBack());
      return false;
    }
    child.unref();
    writeRunLock(dir, child.pid, now);
  } catch {
    releaseRunLock(dir);
    rmSync(jobPath, { force: true });
    recordLaunchError(dir, now, 'advisor run did not start', giveBack());
    return false;
  }
  tryUpdateAdvisorState(dir, () => ({ toolsSinceRun: 0, lastRunAt: now }));
  return true;
}

/**
 * Called for every PostToolUse of the main session (not of a subagent). Counts the call and starts a review when one is due.
 * A session that is or ever was off-record gets no review: the review sends the transcript, off-record stretch included.
 * Returns true when a run was started. A state.lock still busy after STATE_LOCK_WAIT_MS skips this call's count and decision.
 */
export function onMainToolCall({ stateDir, directory, transcriptPath, sessionId, env = process.env, now = Date.now() }) {
  if (!advisorEnabled(env) || offRecordEverSync(sessionId, env)) return false;
  const dir = sessionAdvisorDir(advisorDir(stateDir), sessionId);
  const state = tryUpdateAdvisorState(dir, (current) => ({
    toolsSinceRun: current.toolsSinceRun + 1,
    lastRunAt: current.lastRunAt ?? now,
  }));
  if (!state || !transcriptPath || !isRunDue(state, now, advisorConfig(env)) || runInProgress(dir, now)) return false;
  return startAdvisorRun({ dir, job: { stateDir, directory, transcriptPath, sessionId: sessionId || '' }, env, now });
}
