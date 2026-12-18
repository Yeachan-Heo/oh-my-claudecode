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

const { createHash } = require('crypto');
const fs = require('fs');
const { homedir } = require('os');
const { basename, join } = require('path');

const FILE_NAME = 'crashes.jsonl';
const ROTATE_BYTES = 2 * 1024 * 1024;
const TOP_FRAMES = 3;
const MAX_MESSAGE_CHARS = 500;

let cachedVersion;

function crashLogEnabled(env = process.env) {
  return env.OMC_CRASH_LOG === '1';
}

function crashLogDir(env = process.env) {
  return env.OMC_CRASH_LOG_DIR || join(homedir(), '.omc', 'state', 'crash');
}

// owner/repo of the plugin's GitHub repository, from package.json (undefined when it is not a GitHub URL).
function packageRepository() {
  try {
    const url = String(require(join(__dirname, '..', '..', 'package.json')).repository?.url || '');
    const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
    return match ? match[1] : undefined;
  } catch {
    return undefined;
  }
}

function packageVersion() {
  if (cachedVersion === undefined) {
    try {
      cachedVersion = String(require(join(__dirname, '..', '..', 'package.json')).version);
    } catch {
      cachedVersion = 'unknown';
    }
  }
  return cachedVersion;
}

// One stack frame without the parts that change between machines: each absolute path keeps its last segment, and a
// column number after a line number is dropped. "at f (/home/jan/a/run.js:10:5)" becomes "at f (run.js:10)".
function normalizeFrame(line) {
  return String(line)
    .trim()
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

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_CHARS);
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

/**
 * Appends one row and returns it, or returns undefined when the journal is off or the row cannot be written.
 * entry: { component ('hook' | 'mcp' | 'cli'), hook (script name), kind ('exit-nonzero' | 'timeout' | 'uncaught'),
 * exitCode, message, stack }.
 */
function recordCrash(entry, env = process.env) {
  if (!crashLogEnabled(env)) return undefined;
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
    fs.mkdirSync(dir, { recursive: true });
    const file = join(dir, FILE_NAME);
    rotateIfNeeded(file);
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return row;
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
    process.exit(1);
  };
  process.on('uncaughtException', handle);
  process.on('unhandledRejection', handle);
  return true;
}

module.exports = {
  crashLogEnabled,
  crashLogDir,
  crashSignature,
  installCrashHandlers,
  normalizeFrame,
  packageRepository,
  recordCrash,
};
