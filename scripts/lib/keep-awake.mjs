/* global process, console, URL */
// Keeps the computer awake while an OMC session works (opt-in: OMC_KEEP_AWAKE=1).
//
// Each session writes a lease file with an expiry time. A detached holder (scripts/keep-awake-holder.mjs) runs one OS sleep
// inhibitor while any lease is live, and ends once none is. The behaviour follows the keep-awake setting described in the
// kilocode docs (MIT, docs/settings/keep-awake.md); no code was copied.
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'fs';
import { delimiter, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteFileSync, ensureDirSync } from './atomic-write.mjs';
import { getOmcConfigDir } from './config-dir.mjs';
import { processStartIdentity, withStateFileLockSync } from './state-lock.mjs';

const DIR_NAME = 'keep-awake';
const HOLDER_FILE = 'holder.json';
const UNAVAILABLE_FILE = 'unavailable.json';
const FAILED_FILE = 'failed.json';
const RESERVED_NAMES = new Set(['holder', 'unavailable', 'failed']);
const SAFETY_MARGIN_SEC = 60;
const DEFAULT_POLL_MS = 5000;
// A holder record refreshed within this many polls is alive without a probe (see holderFresh).
const FRESH_POLLS = 3;
// After an inhibitor fails while a lease is live, the next start is held back this long; see ensureHolder.
const INHIBITOR_RETRY_MS = 10 * 60 * 1000;
const HOLDER_SCRIPT = fileURLToPath(new URL('../keep-awake-holder.mjs', import.meta.url));

export function keepAwakeDir() {
  return join(getOmcConfigDir(), DIR_NAME);
}

export function holderPath() {
  return join(keepAwakeDir(), HOLDER_FILE);
}

export function keepAwakePollMs(env = process.env) {
  const ms = Number(env.OMC_KEEP_AWAKE_POLL_MS);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : DEFAULT_POLL_MS;
}

/** The program that holds the sleep inhibitor on a platform, or null when none exists there. */
export function inhibitorProgram(platform) {
  if (platform === 'darwin') return 'caffeinate';
  if (platform === 'linux') return 'systemd-inhibit';
  if (platform === 'win32') return 'powershell';
  return null;
}

/** The argv that holds a sleep inhibitor until the process with `holderPid` ends. */
export function inhibitorCommand(platform, holderPid) {
  if (platform === 'darwin') return ['caffeinate', '-i', '-w', String(holderPid)];
  if (platform === 'linux') {
    return [
      'systemd-inhibit',
      '--what=sleep',
      '--who=OMC',
      '--why=OMC session busy',
      '--mode=block',
      'sh',
      '-c',
      `while kill -0 ${holderPid}; do sleep 5; done`,
    ];
  }
  if (platform === 'win32') {
    const script = [
      `$t = Add-Type -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);' -Name Power -Namespace OmcKeepAwake -PassThru`,
      '$t::SetThreadExecutionState(0x80000001) | Out-Null',
      `Wait-Process -Id ${holderPid}`,
    ].join('; ');
    return ['powershell', '-NoProfile', '-NonInteractive', '-Command', script];
  }
  return null;
}

/** Lease file name for a session. Ids that are not plain names, or that clash with the holder files, are hashed. */
function leaseName(sessionId) {
  const id = sessionId ? String(sessionId) : 'default';
  const plain = /^[A-Za-z0-9_-]{1,128}$/.test(id) && !RESERVED_NAMES.has(id);
  return `${plain ? id : createHash('sha256').update(id).digest('hex')}.json`;
}

function leasePath(sessionId) {
  return join(keepAwakeDir(), leaseName(sessionId));
}

function readUntil(path) {
  try {
    const until = Number(JSON.parse(readFileSync(path, 'utf8')).until);
    return Number.isFinite(until) ? until : 0;
  } catch {
    return 0;
  }
}

function writeLease(path, until) {
  ensureDirSync(dirname(path));
  atomicWriteFileSync(path, JSON.stringify({ until }));
}

function envTtlSec(env) {
  const sec = Number(env.OMC_KEEP_AWAKE_TTL_SEC);
  return Number.isFinite(sec) && sec > 0 ? sec : 0;
}

/**
 * Extends the lease of `sessionId` to `ttlSec` from now (or to OMC_KEEP_AWAKE_TTL_SEC when that is longer). The lease file is
 * written only when less than ttlSec - 60 s of it remain, since the hooks call this on every tool use. Returns a one-time notice
 * when no inhibitor can run here, otherwise null.
 */
export function touchLease(sessionId, ttlSec, env = process.env) {
  if (env.OMC_KEEP_AWAKE !== '1') return null;
  const ttl = Math.max(ttlSec, envTtlSec(env));
  const path = leasePath(sessionId);
  const now = Date.now();
  if (readUntil(path) - now < (ttl - SAFETY_MARGIN_SEC) * 1000) writeLease(path, now + ttl * 1000);
  return ensureHolder(env);
}

/** Extends the lease of `sessionId` to at least `sec` from now. Returns the same notice as touchLease. */
export function graceLease(sessionId, sec, env = process.env) {
  if (env.OMC_KEEP_AWAKE !== '1') return null;
  const path = leasePath(sessionId);
  writeLease(path, Math.max(readUntil(path), Date.now() + sec * 1000));
  return ensureHolder(env);
}

/** Removes the lease of `sessionId`; the holder ends on its next poll when no other lease is live. */
export function releaseLease(sessionId) {
  rmSync(leasePath(sessionId), { force: true });
}

function leaseFiles(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith('.json') && name !== HOLDER_FILE && name !== UNAVAILABLE_FILE && name !== FAILED_FILE)
    .map((name) => join(dir, name));
}

/** True when some lease in `dir` ends after `now`. */
export function hasLiveLease(dir = keepAwakeDir(), now = Date.now()) {
  return leaseFiles(dir).some((file) => readUntil(file) > now);
}

/**
 * The holder record: the holder's pid and the start identity of that process (null when the platform gives none). A missing or
 * unreadable record reads as no holder.
 */
export function readHolder(path = holderPath()) {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const pid = Number(record.pid);
    return { pid: Number.isSafeInteger(pid) ? pid : 0, start: typeof record.start === 'string' ? record.start : null };
  } catch {
    return { pid: 0, start: null };
  }
}

/** The holder refreshes the mtime of its record on every poll (beatHolder); a record refreshed recently is trusted without a probe. */
function holderFresh(record, pollMs) {
  try {
    return statSync(record).mtimeMs > Date.now() - FRESH_POLLS * pollMs;
  } catch {
    return false;
  }
}

/** Called by the holder on every poll: refreshes its own record, and only its own (a record of another holder is left alone). */
export function beatHolder(path = holderPath()) {
  if (readHolder(path).pid !== process.pid) return;
  const now = new Date();
  try {
    utimesSync(path, now, now);
  } catch {
    // The record was removed; the holder ends on its next lease check.
  }
}

/** True when a process with `pid` exists, is not a zombie and is one of this user's processes (EPERM is another user's). */
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch {
    return true;
  }
}

function commandOnPath(program, env) {
  const names = process.platform === 'win32' ? [`${program}.exe`] : [program];
  const dirs = String(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  return dirs.some((dir) => names.some((name) => existsSync(join(dir, name))));
}

/**
 * True when the recorded holder is alive and is still the process that was recorded. A pid alone is not enough: after a reboot or a
 * SIGKILL the pid can belong to an unrelated process. An unknown identity (the probe failed) counts as the recorded process. The
 * probe runs a process on macOS and Windows, so ensureHolder calls this only when the record is not fresh.
 */
function holderAlive(record) {
  const { pid, start } = readHolder(record);
  if (!pidAlive(pid)) return false;
  if (start === null) return true;
  const current = processStartIdentity(pid);
  return current === null || current === start;
}

/**
 * The record of an inhibitor that failed or ended while a lease was live: its program, the failure time and whether the notice was
 * given. A missing or unreadable record reads as no failure.
 */
function readFailure(dir) {
  try {
    const failure = JSON.parse(readFileSync(join(dir, FAILED_FILE), 'utf8'));
    return Number.isFinite(failure.at) ? failure : null;
  } catch {
    return null;
  }
}

/** Records that the inhibitor `command` failed now; called by the holder, which then ends. */
export function recordInhibitorFailure(command) {
  ensureDirSync(keepAwakeDir());
  atomicWriteFileSync(join(keepAwakeDir(), FAILED_FILE), JSON.stringify({ command, at: Date.now(), notified: false }));
}

/**
 * Starts the detached holder unless a live one exists. A record that the holder refreshed within FRESH_POLLS polls, with a live pid, is
 * trusted without a probe; otherwise the recorded holder is probed. The lock covers only the check of the holder file and the start,
 * not the holder's life. Returns the notice when no inhibitor can run here (once) or when one failed while a lease was live (once
 * per retry interval). Before the retry the inhibitor is not started again.
 */
export function ensureHolder(env = process.env) {
  const dir = keepAwakeDir();
  const program = inhibitorProgram(process.platform);
  const marker = join(dir, UNAVAILABLE_FILE);
  if (!program || !commandOnPath(program, env)) {
    if (existsSync(marker)) return null;
    ensureDirSync(dir);
    atomicWriteFileSync(marker, JSON.stringify({ command: program ?? process.platform }));
    const why = program ? `"${program}" was not found on PATH` : `there is no sleep inhibitor on ${process.platform}`;
    return `[OMC KEEP AWAKE] ${why}, so the computer may sleep while the session works. Install it or unset OMC_KEEP_AWAKE.`;
  }
  rmSync(marker, { force: true });
  ensureDirSync(dir);
  const record = holderPath();
  if (holderFresh(record, keepAwakePollMs(env)) && pidAlive(readHolder(record).pid)) return null;
  if (holderAlive(record)) return null;
  const failedPath = join(dir, FAILED_FILE);
  const failure = readFailure(dir);
  if (failure) {
    if (Date.now() - failure.at < INHIBITOR_RETRY_MS) {
      if (failure.notified) return null;
      atomicWriteFileSync(failedPath, JSON.stringify({ ...failure, notified: true }));
      return `[OMC KEEP AWAKE] the sleep inhibitor "${failure.command}" stopped while a session was busy, so the computer may sleep while it works. OMC tries again in about ${INHIBITOR_RETRY_MS / 60_000} minutes. Unset OMC_KEEP_AWAKE to stop this.`;
    }
    rmSync(failedPath, { force: true });
  }
  withStateFileLockSync(record, () => {
    if (holderAlive(record)) return;
    const child = spawn(process.execPath, [HOLDER_SCRIPT], { detached: true, stdio: 'ignore', windowsHide: true, env });
    child.on('error', () => {});
    child.unref();
    if (child.pid) {
      const start = processStartIdentity(child.pid);
      atomicWriteFileSync(record, JSON.stringify({ pid: child.pid, start: start === 'absent' ? null : start }));
    }
  });
  return null;
}

/**
 * Makes the next console.log of a hook print its JSON with `text` as systemMessage (a shown notice, not a block). The hook
 * still prints its own output; a message that is not a JSON object passes through unchanged.
 */
export function deliverSystemMessage(text) {
  const print = console.log.bind(console);
  let pending = text;
  console.log = (...args) => {
    if (pending && typeof args[0] === 'string') {
      try {
        const output = JSON.parse(args[0]);
        if (output && typeof output === 'object' && !Array.isArray(output)) {
          output.systemMessage = [output.systemMessage, pending].filter(Boolean).join('\n');
          delete output.suppressOutput;
          args[0] = JSON.stringify(output);
          pending = null;
        }
      } catch {
        // Not a JSON hook output: printed as it is.
      }
    }
    print(...args);
  };
}
