'use strict';
/* global require, module, process, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS module loaded by run.cjs and the MCP/CLI entry points */
/**
 * Crash journal for hooks, the MCP server and the CLI. Opt-in: nothing is written unless OMC_CRASH_LOG=1.
 *
 * One directory for every writer and the reader: OMC_CRASH_LOG_DIR, otherwise <home>/.omc/state/crash. CLAUDE_PLUGIN_DATA is
 * not read, because only hook processes get it and `omc crash` in a terminal would read another directory.
 *
 * Each failure is one JSON row in crashes.jsonl. The signature groups rows: sha256 of the kind, the script name and the top
 * three stack frames with absolute paths and column numbers removed; without frames it is kind, script name and exit code.
 * Writing never throws and never changes an exit code. The file rotates at 2 MiB and keeps two older files.
 */

const { createHash, randomBytes } = require('crypto');
const fs = require('fs');
const { homedir } = require('os');
const { basename, dirname, join } = require('path');
const { memorySwitch } = require('./memory-switch.cjs');

const FILE_NAME = 'crashes.jsonl';
// The journal holds command output and paths: owner-only, on creation (the umask cannot widen it).
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const ROTATE_BYTES = 2 * 1024 * 1024;
const TOP_FRAMES = 3;
const MAX_MESSAGE_CHARS = 500;

const PACKAGE_NAME = 'oh-my-claude-sisyphus';

let cachedVersion;
let cachedPackageJson;

function crashLogEnabled(env = process.env) {
  return env.OMC_CRASH_LOG === '1';
}

function crashLogDir(env = process.env) {
  return env.OMC_CRASH_LOG_DIR || join(homedir(), '.omc', 'state', 'crash');
}

// The plugin's package.json. This file sits in scripts/lib in the source tree and in bridge/ in the esbuild bundle, so the
// package root is the nearest ancestor directory whose package.json names the plugin, not a fixed relative path.
function findPackageJson(start) {
  for (let dir = start; ;) {
    try {
      const candidate = require(join(dir, 'package.json'));
      if (candidate && candidate.name === PACKAGE_NAME) return candidate;
    } catch { /* no readable package.json in this directory */ }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function packageJson() {
  if (cachedPackageJson === undefined) cachedPackageJson = findPackageJson(__dirname);
  return cachedPackageJson;
}

// owner/repo of the plugin's GitHub repository, from package.json (undefined when it is not a GitHub URL).
function packageRepository() {
  const url = String(packageJson()?.repository?.url || '');
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  return match ? match[1] : undefined;
}

function packageVersion() {
  if (cachedVersion === undefined) {
    const version = packageJson()?.version;
    cachedVersion = typeof version === 'string' && version ? version : 'unknown';
  }
  return cachedVersion;
}

// One stack frame without the parts that change between machines: each absolute path keeps its last segment, and a
// column number after a line number is dropped. "at f (/home/jan/a/run.js:10:5)" becomes "at f (run.js:10)".
// An ESM frame prints its path as a file:// URL; the scheme goes first, so the path is an absolute path like the others.
function normalizeFrame(line) {
  return String(line)
    .trim()
    .replace(/file:\/\/(?:localhost)?/gi, '')
    .replace(/(^|[\s(])((?:[A-Za-z]:)?[\\/][^\s()]*)/g, (_match, before, path) => before + path.split(/[\\/]/).pop())
    .replace(/:(\d+):\d+/g, ':$1');
}

function topFrames(stack) {
  return String(stack || '')
    .split('\n')
    .filter((line) => /^\s*at\s/.test(line))
    .slice(0, TOP_FRAMES)
    .map(normalizeFrame);
}

function crashSignature({ kind, hook, exitCode, stack }) {
  const frames = topFrames(stack);
  const parts = [String(kind), basename(String(hook || ''))];
  if (frames.length > 0) parts.push(...frames);
  else parts.push(String(exitCode ?? ''));
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

// Control characters (an escape sequence among them) become spaces, so a row never carries terminal codes.
// eslint-disable-next-line no-control-regex -- the control characters are what this removes
const CONTROL = /[\u0000-\u001f\u007f]/g;

function oneLine(text) {
  return String(text || '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_CHARS);
}

function rotateIfNeeded(file) {
  try {
    if (fs.statSync(file).size <= ROTATE_BYTES) return;
  } catch {
    return;
  }
  fs.rmSync(`${file}.2`, { force: true });
  try { fs.renameSync(`${file}.1`, `${file}.2`); } catch { /* no older file */ }
  fs.renameSync(file, `${file}.1`);
}

// The home directory by the rule of lib/off-record-gate.mjs; undefined when the environment names none.
function userHomeDir(env) {
  return env.OS === 'Windows_NT' ? env.USERPROFILE || env.HOME : env.HOME;
}

// Whether a marker file stands, or cannot be read: the rule of markerStandsSync in lib/off-record-gate.mjs (this module is
// CommonJS and cannot import it). ENOENT means absent, unless an ancestor of the path is a file: the first existing ancestor decides.
function markerStands(path) {
  try {
    // lstat: a dangling link in place of the marker is a marker.
    fs.lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code !== 'ENOENT') return true;
  }
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    try {
      return !fs.statSync(dir).isDirectory();
    } catch (error) {
      if (error?.code !== 'ENOENT') return true;
    }
    if (dirname(dir) === dir) return false;
  }
}

// The off-record marker of a session, read by the rule of lib/off-record-gate.mjs. True only with the off-record switch on
// (memorySwitch('offRecord'): OMC_OFF_RECORD=1, or OMC_MEMORY=1 with OMC_OFF_RECORD unset), a session id, and its marker
// standing or unreadable in <Jev log directory>/off-record.
function isOffRecordSession(sessionId, env = process.env) {
  if (!memorySwitch('offRecord', env) || !sessionId) return false;
  const logDir = env.OMC_JEV_LOG_DIR || (userHomeDir(env) ? join(userHomeDir(env), '.omc', 'state', 'jev') : undefined);
  if (!logDir) return false;
  return markerStands(join(logDir, 'off-record', String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)));
}

/**
 * Appends one row and returns it, or returns undefined when the journal is off or the row cannot be written.
 * entry: { component ('hook' | 'mcp' | 'cli'), hook (script name), kind ('exit-nonzero' | 'timeout' | 'uncaught'),
 * exitCode, message, stack, sessionId }. An off-record session (see isOffRecordSession) writes no row.
 */
function recordCrash(entry, env = process.env) {
  if (!crashLogEnabled(env)) return undefined;
  // The relay sends every row it finds, from any session, so an off-record session writes none. The session is the caller's, else CLAUDE_CODE_SESSION_ID.
  if (isOffRecordSession(entry.sessionId || env.CLAUDE_CODE_SESSION_ID, env)) return undefined;
  try {
    const hook = basename(String(entry.hook || ''));
    const exitCode = Number.isInteger(entry.exitCode) ? entry.exitCode : null;
    const stack = String(entry.stack || '');
    const row = {
      ts: new Date().toISOString(),
      component: entry.component || 'hook',
      hook,
      kind: entry.kind,
      exit_code: exitCode,
      version: packageVersion(),
      node: process.version,
      platform: process.platform,
      signature: crashSignature({ kind: entry.kind, hook, exitCode, stack }),
      message: oneLine(entry.message || stack.split('\n').find((line) => line.trim()) || ''),
    };
    const dir = crashLogDir(env);
    fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    const file = join(dir, FILE_NAME);
    rotateIfNeeded(file);
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    return row;
  } catch {
    return undefined;
  }
}

const INDEX_FILE = 'crash-index.json';
const JOURNAL_READ_ORDER = ['crashes.jsonl.2', 'crashes.jsonl.1', FILE_NAME];
const NUDGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Every readable row of the journal and its rotated files, oldest file first. A torn line is skipped. */
function readCrashRows(dir) {
  const rows = [];
  for (const name of JOURNAL_READ_ORDER) {
    const file = join(dir, name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        // An interrupted write leaves a torn line; the rest of the journal stays readable.
      }
    }
  }
  return rows;
}

/** crash-index.json: { <signature>: { issue_url }, nudged_at }. A missing or broken file reads as empty. */
function readCrashIndex(dir) {
  const file = join(dir, INDEX_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

// Written whole to a temporary file and renamed over the index, so a reader never sees a half-written file.
function writeCrashIndex(dir, index) {
  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const file = join(dir, INDEX_FILE);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** Groups rows by signature, newest group first. `index` is the parsed crash-index.json. */
function groupCrashRows(rows, index = {}) {
  const groups = new Map();
  for (const row of rows) {
    const existing = groups.get(row.signature);
    if (existing) {
      existing.count += 1;
      if (row.ts < existing.first) existing.first = row.ts;
      if (row.ts > existing.last) {
        existing.last = row.ts;
        existing.message = row.message;
      }
      continue;
    }
    const issueUrl = index[row.signature]?.issue_url;
    groups.set(row.signature, {
      signature: row.signature,
      count: 1,
      first: row.ts,
      last: row.ts,
      hook: row.hook,
      kind: row.kind,
      message: row.message,
      reported: Boolean(issueUrl),
      ...(issueUrl ? { issue_url: issueUrl } : {}),
    });
  }
  return [...groups.values()].sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
}

/** The text of one crash group before sanitizing: what the report and the relay send. */
function crashReportBody(group, rows) {
  const last = rows[rows.length - 1];
  return [
    'A hook, MCP server or CLI process failed. Recorded by omc crash.',
    `kind: ${group.kind}`,
    `component: ${last.component}`,
    `hook: ${group.hook}`,
    `exit code: ${last.exit_code ?? 'none'}`,
    `occurrences: ${group.count} (first ${group.first}, last ${group.last})`,
    `omc version: ${last.version}, node ${last.node}, platform ${last.platform}`,
    `message: ${group.message}`,
  ].join('\n');
}

/**
 * The line for the user (systemMessage, not the model) when some signature has no issue yet and the last nudge is more than
 * 24 hours old. Writes the time of this nudge into the index. Undefined when there is nothing to say or the journal is off.
 */
function crashNudgeMessage(env = process.env, now = Date.now()) {
  if (!crashLogEnabled(env)) return undefined;
  try {
    const dir = crashLogDir(env);
    const index = readCrashIndex(dir);
    const signatures = new Set(readCrashRows(dir).map((row) => row.signature));
    const unreported = [...signatures].filter((signature) => !index[signature]?.issue_url).length;
    if (unreported === 0) return undefined;
    const last = Date.parse(index.nudged_at);
    if (Number.isFinite(last) && now - last < NUDGE_INTERVAL_MS) return undefined;
    writeCrashIndex(dir, { ...index, nudged_at: new Date(now).toISOString() });
    return `omc: ${unreported} crash ${unreported === 1 ? 'signature' : 'signatures'} not reported yet. Run "omc crash list" to see them.`;
  } catch {
    return undefined;
  }
}

/**
 * For mcp and cli entry points: an uncaught exception or unhandled rejection writes one row and ends the process with
 * exit code 1, since the process does not continue in an unknown state. Registered only when OMC_CRASH_LOG=1.
 */
function installCrashHandlers(component, env = process.env) {
  if (!crashLogEnabled(env)) return false;
  const handle = (error) => {
    const isError = error instanceof Error;
    recordCrash({
      component,
      hook: component,
      kind: 'uncaught',
      exitCode: 1,
      message: isError ? error.message : String(error),
      stack: isError && error.stack ? error.stack : '',
    }, env);
    // This handler replaces Node's default report, so the stack goes to stderr here; the journal keeps only the message.
    try { process.stderr.write(`${isError && error.stack ? error.stack : String(error)}\n`); } catch { /* never changes the exit code */ }
    process.exit(1);
  };
  process.on('uncaughtException', handle);
  process.on('unhandledRejection', handle);
  return true;
}

module.exports = {
  crashLogEnabled,
  crashLogDir,
  crashNudgeMessage,
  crashReportBody,
  crashSignature,
  groupCrashRows,
  installCrashHandlers,
  normalizeFrame,
  packageRepository,
  packageVersion,
  readCrashIndex,
  readCrashRows,
  recordCrash,
  writeCrashIndex,
};
