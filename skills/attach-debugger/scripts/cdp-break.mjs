#!/usr/bin/env node
// Drive the built-in Node inspector over the Chrome DevTools Protocol.
// Pattern adapted from hermes-agent optional-skills/software-development/node-inspect-debugger (MIT).
// Uses only the global WebSocket and fetch of Node 22; no npm dependencies.
//
// Modes (exactly one):
//   --break <url-regex>:<line> [--eval EXPR ...]   pause at a breakpoint, print JSON, resume
//   --heap-snapshot <file>                         write a V8 heapsnapshot
//   --cpu-profile <ms> <file>                      record a V8 CPU profile for <ms> milliseconds
//
// Exit codes: 0 success, 1 runtime failure (connection, timeout, CDP error), 2 usage error.

import { closeSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

// Node 22's global WebSocket, named explicitly; the version check below exits before it is used on older Node.
const { WebSocket } = globalThis;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_VALUE_CHARS = 2048;
// Local variables whose names look like credentials are printed as <redacted> unless --show-secrets.
const SECRET_NAME = /token|secret|passw|cookie|auth|key|credential|pwd|jwt|dsn|connection_?string|database_?url/i;
const USAGE = `usage: node cdp-break.mjs --port PORT [--host 127.0.0.1] [--timeout SEC] [--show-secrets] [--allow-side-effects]
  (--break URL_REGEX:LINE [--eval EXPR ...] | --heap-snapshot FILE | --cpu-profile MS FILE)`;

function usageError(message) {
  process.stderr.write(`cdp-break: ${message}\n${USAGE}\n`);
  process.exit(2);
}

if (Number(process.versions.node.split('.')[0]) < 22) {
  usageError(`requires Node 22 or newer (global WebSocket); found ${process.versions.node}`);
}

function parseArgs(argv) {
  const opts = {
    host: '127.0.0.1', port: null, timeout: 30, breakSpec: null, evals: [], heapFile: null, cpuMs: null, cpuFile: null,
    showSecrets: false, allowSideEffects: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) usageError(`${arg} needs a value`);
      return argv[++i];
    };
    switch (arg) {
      case '--host': opts.host = next(); break;
      case '--port': opts.port = Number(next()); break;
      case '--timeout': opts.timeout = Number(next()); break;
      case '--break': opts.breakSpec = next(); break;
      case '--eval': opts.evals.push(next()); break;
      case '--show-secrets': opts.showSecrets = true; break;
      case '--allow-side-effects': opts.allowSideEffects = true; break;
      case '--heap-snapshot': opts.heapFile = next(); break;
      case '--cpu-profile':
        opts.cpuMs = Number(next());
        if (i + 1 >= argv.length) usageError('--cpu-profile needs MS and FILE');
        opts.cpuFile = argv[++i];
        break;
      case '--help': case '-h': process.stdout.write(`${USAGE}\n`); process.exit(0); break;
      default: usageError(`unknown argument ${arg}`);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

if (!LOOPBACK_HOSTS.has(opts.host)) usageError(`--host must be loopback only (127.0.0.1, localhost or ::1), got ${opts.host}`);
if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) usageError('--port must be an integer from 1 to 65535');
if (!Number.isFinite(opts.timeout) || opts.timeout <= 0) usageError('--timeout must be a positive number of seconds');

const modes = [opts.breakSpec !== null, opts.heapFile !== null, opts.cpuMs !== null].filter(Boolean).length;
if (modes !== 1) usageError('choose exactly one of --break, --heap-snapshot, --cpu-profile');

let breakTarget = null;
if (opts.breakSpec !== null) {
  const match = opts.breakSpec.match(/^(.+):(\d+)$/);
  if (!match || Number(match[2]) < 1) usageError('--break must be URL_REGEX:LINE with LINE >= 1');
  breakTarget = { urlRegex: match[1], lineNumber: Number(match[2]) - 1 };
}
if (opts.cpuMs !== null && (!Number.isInteger(opts.cpuMs) || opts.cpuMs <= 0 || !opts.cpuFile)) {
  usageError('--cpu-profile needs a positive integer MS and a FILE');
}

const hostPart = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
const base = `http://${hostPart}:${opts.port}`;

function fail(message) {
  process.stderr.write(`cdp-break: ${message}\n`);
  process.exit(1);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A target's WebSocket URL must be ws: or wss:, on a loopback host, on the port that was probed.
function isInspectorSocketUrl(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return false;
  const port = url.port === '' ? (url.protocol === 'wss:' ? 443 : 80) : Number(url.port);
  return LOOPBACK_HOSTS.has(url.hostname.replace(/^\[(.*)\]$/, '$1')) && port === opts.port;
}

async function findTargetSocket() {
  // A redirect is an error: the inspector answers on the probed port, and no other host is asked.
  const response = await fetch(`${base}/json/list`, { redirect: 'error' });
  if (!response.ok) throw new Error(`/json/list returned HTTP ${response.status}`);
  const targets = await response.json();
  const target = targets.find((t) => typeof t.webSocketDebuggerUrl === 'string');
  if (!target) throw new Error('no debuggable target on the inspector port');
  if (!isInspectorSocketUrl(target.webSocketDebuggerUrl)) {
    throw new Error(`inspector target is not a loopback WebSocket URL on port ${opts.port}`);
  }
  return target.webSocketDebuggerUrl;
}

// Minimal CDP client: request/response by id, plus event listeners by method name.
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result ?? {});
        return;
      }
      for (const handler of this.listeners.get(msg.method) ?? []) handler(msg.params ?? {});
    };
    ws.onclose = () => {
      for (const entry of this.pending.values()) entry.reject(new Error('inspector connection closed'));
      this.pending.clear();
    };
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    const reply = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
    return withTimeout(reply, opts.timeout * 1000, method);
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }

  close() {
    this.ws.close();
  }
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error(`could not open inspector WebSocket ${url}`));
  });
}

function describeValue(remote) {
  if (remote === undefined || remote === null) return null;
  const value = 'value' in remote ? remote.value : (remote.description ?? remote.type ?? null);
  if (typeof value !== 'string' || value.length <= MAX_VALUE_CHARS) return value;
  return `${value.slice(0, MAX_VALUE_CHARS)}...[truncated, ${value.length} chars]`;
}

// Reads every scope of the top frame except the global one. Inner scopes come first, so an inner
// variable hides an outer one with the same name.
async function readLocals(cdp, frame) {
  const locals = {};
  for (const scope of frame.scopeChain) {
    if (scope.type === 'global') continue;
    const { result } = await cdp.send('Runtime.getProperties', { objectId: scope.object.objectId, ownProperties: true });
    for (const prop of result) {
      if (!prop.value || Object.hasOwn(locals, prop.name)) continue;
      locals[prop.name] = !opts.showSecrets && SECRET_NAME.test(prop.name) ? '<redacted>' : describeValue(prop.value);
    }
  }
  return locals;
}

async function evaluateAll(cdp, frame, expressions) {
  const values = [];
  for (const expression of expressions) {
    try {
      const { result, exceptionDetails } = await cdp.send('Debugger.evaluateOnCallFrame', {
        callFrameId: frame.callFrameId,
        expression,
        returnByValue: true,
        silent: true,
        throwOnSideEffect: !opts.allowSideEffects,
      });
      if (exceptionDetails) {
        values.push({ error: exceptionDetails.exception?.description ?? exceptionDetails.text });
      } else {
        values.push(describeValue(result));
      }
    } catch (error) {
      // V8 cannot return some values by value, such as a cyclic object. Report that expression alone so the
      // frames and the other values of this probe are kept.
      values.push({ error: error instanceof Error ? error.message : String(error) });
    }
  }
  return values;
}

async function runBreak(cdp, spec, expressions, timeoutMs) {
  let breakpointId = null;
  let hit = false;
  const paused = new Promise((resolve) => {
    cdp.on('Debugger.paused', (params) => {
      // Only the first breakpoint hit is reported. Other pauses, such as the
      // start-of-script pause under --inspect-brk, are resumed at once.
      if (!hit && params.hitBreakpoints?.includes(breakpointId)) {
        hit = true;
        resolve(params);
      } else {
        cdp.send('Debugger.resume').catch(() => {});
      }
    });
  });
  await cdp.send('Debugger.enable');
  ({ breakpointId } = await cdp.send('Debugger.setBreakpointByUrl', {
    urlRegex: spec.urlRegex,
    lineNumber: spec.lineNumber,
    columnNumber: 0,
  }));
  await cdp.send('Runtime.runIfWaitingForDebugger');

  const params = await withTimeout(paused, timeoutMs, 'waiting for the breakpoint');
  const top = params.callFrames[0];
  const output = {
    reason: params.reason,
    frames: params.callFrames.slice(0, 20).map((f) => ({
      function: f.functionName || '(anonymous)',
      url: f.url,
      line: f.location.lineNumber + 1,
      column: f.location.columnNumber + 1,
    })),
    locals: await readLocals(cdp, top),
    eval: await evaluateAll(cdp, top, expressions),
  };
  await cdp.send('Debugger.resume');
  return output;
}

// Each chunk goes to the file as it arrives, so the snapshot is never held in memory as one string.
async function runHeapSnapshot(cdp, file) {
  const fd = openSync(file, 'w');
  let bytes = 0;
  try {
    cdp.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => {
      writeSync(fd, chunk);
      bytes += Buffer.byteLength(chunk);
    });
    // A target paused by --inspect-brk does not run, and does not answer the snapshot request, until it is
    // resumed. Resume it the same way runBreak does; this is a no-op for a target that is already running.
    await cdp.send('Runtime.runIfWaitingForDebugger');
    await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  } finally {
    closeSync(fd);
  }
  return { file, bytes };
}

async function runCpuProfile(cdp, ms, file) {
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.start');
  // A target paused by --inspect-brk runs no code until it is resumed. Resume it after the profiler starts, so the
  // profile covers the target's code. This is a no-op for a target that is already running.
  await cdp.send('Runtime.runIfWaitingForDebugger');
  await new Promise((resolve) => setTimeout(resolve, ms));
  const { profile } = await cdp.send('Profiler.stop');
  writeFileSync(file, JSON.stringify(profile));
  return { file, nodes: profile.nodes.length, samples: profile.samples.length };
}

async function main() {
  const timeoutMs = opts.timeout * 1000;
  const url = await withTimeout(findTargetSocket(), timeoutMs, 'reading /json/list');
  const cdp = new Cdp(await withTimeout(openSocket(url), timeoutMs, 'opening the inspector WebSocket'));
  try {
    if (breakTarget) {
      return await runBreak(cdp, breakTarget, opts.evals, timeoutMs);
    }
    if (opts.heapFile !== null) {
      return await runHeapSnapshot(cdp, opts.heapFile);
    }
    return await runCpuProfile(cdp, opts.cpuMs, opts.cpuFile);
  } finally {
    cdp.close();
  }
}

// --timeout bounds each request and the whole run; a CPU profile also waits for its own MS.
const runDeadlineMs = opts.timeout * 1000 + (opts.cpuMs ?? 0);

try {
  const output = await withTimeout(main(), runDeadlineMs, 'cdp-break run');
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
