/* global process */
/**
 * The Claude conversation of a team worker. At SessionStart the hook writes {team state}/workers/<worker>/provider-session.json, so a
 * later recovery can reopen the same conversation. Only a team worker writes: outside a team, and on any error, nothing is written
 * and the hook goes on.
 */

import { statSync } from 'fs';
import { isAbsolute, join } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { readRegularFile } from './regular-file.mjs';

const PROVIDER_SESSION_FILE = 'provider-session.json';
const SCHEMA_VERSION = 1;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The team and worker names of OMC_TEAM_WORKER (`<team>/<worker>`), or null when the value has another shape. */
function parseWorker(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('/');
  if (parts.length !== 2) return null;
  const [team, worker] = parts;
  return NAME.test(team) && NAME.test(worker) ? { team, worker } : null;
}

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a process with `pid` exists; one that belongs to another account exists too (EPERM). */
function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// The record of the same launch written by another host stays while that host is alive: a `claude -p` the worker runs under its own
// session is such a host, and the worker's own session is the one to reopen. A record whose host has ended is replaced, and so is any
// other record of another launch, or none. A record that does not name its host is kept. A record that is not a regular file is not read.
function holdsOtherHostOfSameLaunch(path, launchAttemptId, hostPid) {
  let existing;
  try {
    existing = JSON.parse(readRegularFile(path));
  } catch {
    return false;
  }
  if (launchAttemptId === null || existing?.launch_attempt_id !== launchAttemptId || existing?.host_pid === hostPid) return false;
  const otherPid = existing?.host_pid;
  return !(Number.isSafeInteger(otherPid) && otherPid > 0 && !processAlive(otherPid));
}

/**
 * Records the Claude session of the team worker this hook runs for. `data` is the SessionStart input, `env` the process environment
 * and `hostPid` the host process that runs the session. Returns true when the record was written. Never throws.
 */
export function recordWorkerConversation({ data, env = process.env, hostPid, now = Date.now() } = {}) {
  try {
    const worker = parseWorker(env.OMC_TEAM_WORKER);
    const stateRoot = nonEmptyString(env.OMC_TEAM_STATE_ROOT);
    const sessionId = data?.session_id;
    if (!worker || !stateRoot || !isAbsolute(stateRoot)) return false;
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return false;

    const workerDir = join(stateRoot, 'workers', worker.worker);
    if (!isDirectory(workerDir)) return false;

    const path = join(workerDir, PROVIDER_SESSION_FILE);
    const launchAttemptId = nonEmptyString(env.OMC_WORKER_LAUNCH_ATTEMPT_ID);
    const pid = Number.isSafeInteger(hostPid) && hostPid > 0 ? hostPid : null;
    // A /clear starts a new session of the same launch, possibly on a new host, and replaces the record. Any other start by another
    // host of this launch keeps it while that host is alive: a `claude -p` the worker runs is such a start.
    if (data.source !== 'clear' && holdsOtherHostOfSameLaunch(path, launchAttemptId, pid)) return false;

    const record = {
      schema_version: SCHEMA_VERSION,
      provider: 'claude',
      session_id: sessionId,
      transcript_path: nonEmptyString(data.transcript_path),
      cwd: nonEmptyString(data.cwd) ?? nonEmptyString(data.directory) ?? process.cwd(),
      launch_attempt_id: launchAttemptId,
      host_pid: pid,
      source: 'hook',
      recorded_at: new Date(now).toISOString(),
    };
    atomicWriteFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
    return true;
  } catch {
    return false;
  }
}
