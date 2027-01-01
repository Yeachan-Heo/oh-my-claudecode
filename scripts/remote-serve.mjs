/* global process */
// The remote end of remote_task. ssh runs this as the forced command of an authorized key:
//   command="node .../remote-serve.mjs --grant NAME",restrict
// It reads one JSON request line from stdin, checks the workspace against this host's trusted list, lowers the
// permission mode to this host's ceiling, takes one of the grant's run slots and runs `claude -p` in the workspace.
// Its `op` is task (the default) or overview; remote-grants.json in the config root lists what each grant may run.
// It writes NDJSON events to stdout. The caller keeps stdin open while the run lasts; closing stdin stops the run.
// Event names and limits follow docs/design/2026-12-02-cross-instance-sub-sessions.md of qwen-code (Apache-2.0).

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { homedir } from 'os';
import { dirname, isAbsolute, join } from 'path';
import { fileURLToPath } from 'url';
import {
  GRANT_PATTERN,
  PERMISSION_MODES,
  REMOTE_OPS,
  REMOTE_SLOT_LIMIT,
  RemoteError,
  acquireSlot,
  allowedOps,
  freeSlots,
  isTrustedWorkspace,
  permissionAtMost,
  readCeiling,
  releaseSlot,
} from './lib/remote-runs.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const KEEPALIVE_MS = 15_000;
const KILL_GRACE_MS = 1_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const STDERR_TAIL_CHARS = 2048;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;
const OVERVIEW_TIMEOUT_MS = 8_000;
const OVERVIEW_MAX_BYTES = 4 * 1024 * 1024;

function grantFromArgs(args) {
  const index = args.indexOf('--grant');
  const grant = index === -1 ? undefined : args[index + 1];
  if (grant === undefined || !GRANT_PATTERN.test(grant)) {
    process.stderr.write('remote-serve: --grant NAME is required (1 to 64 letters, digits, "_" or "-")\n');
    process.exit(2);
  }
  return grant;
}

const grant = grantFromArgs(process.argv.slice(2));
let requestSeen = false;
let finished = false;
let cancelled = false;
let child;
let slot;
let runId;
let keepaliveTimer;
let killTimer;
let completion;
let firstTurnSeen = false;
let stderrTail = '';
let stdoutBuffer = '';

// A caller that has gone away must not fail the run's last write.
process.stdout.on('error', () => {});

function emit(event) {
  if (!finished) process.stdout.write(`${JSON.stringify(event)}\n`);
}

function finish() {
  if (finished) return;
  finished = true;
  clearInterval(keepaliveTimer);
  clearTimeout(killTimer);
  releaseSlot(slot, runId);
  process.stdin.destroy();
}

function fail(code, message) {
  emit({ event: 'error', code, message });
  finish();
}

function signalChild(signal) {
  if (child === undefined) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process is already gone.
    }
  }
}

/** Stops the run: SIGTERM to its process group now, SIGKILL after a grace period if it is still there. */
function cancel() {
  if (finished || cancelled) return;
  cancelled = true;
  if (child === undefined) {
    finish();
    return;
  }
  signalChild('SIGTERM');
  // The group is signalled even after the leader exited: a process it started may still hold the output open.
  killTimer = setTimeout(() => signalChild('SIGKILL'), KILL_GRACE_MS);
}

function parseRequest(request) {
  const { workspace, task, model, permission_mode: requested } = request;
  if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
    throw new RemoteError('bad_request', 'workspace must be an absolute path');
  }
  if (typeof task !== 'string' || task.trim() === '') {
    throw new RemoteError('bad_request', 'task must be a non-empty string');
  }
  if (model !== undefined && (typeof model !== 'string' || !MODEL_PATTERN.test(model))) {
    throw new RemoteError('bad_request', 'model has an unsupported form');
  }
  if (requested !== undefined && !PERMISSION_MODES.includes(requested)) {
    throw new RemoteError('bad_request', `permission_mode must be one of ${PERMISSION_MODES.join(', ')}`);
  }
  return { workspace, task, model, requested: requested ?? 'default' };
}

/** A stream-json line longer than this is dropped, so one runaway line cannot grow the buffer without bound. */
const CLAUDE_LINE_CAP_CHARS = 16 * 1024 * 1024;
/**
 * The completion text goes out in parts of this many characters. With every character escaped as \u00XX a part line
 * stays under the 64 KiB line limit; the client joins the parts in order.
 */
const COMPLETION_PART_CHARS = 8 * 1024;
let droppingLine = false;

function handleClaudeLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message?.type === 'assistant' && !firstTurnSeen) {
    firstTurnSeen = true;
    emit({ event: 'first_turn' });
  }
  if (message?.type === 'result') {
    const text = typeof message.result === 'string' ? message.result : '';
    completion = { is_error: message.is_error === true, subtype: message.subtype ?? null };
    // Every part is its own event, so the run log keeps the whole text.
    const parts = Math.max(1, Math.ceil(text.length / COMPLETION_PART_CHARS));
    for (let part = 0; part < parts; part += 1) {
      emit({
        event: 'completion',
        part,
        parts,
        text: text.slice(part * COMPLETION_PART_CHARS, (part + 1) * COMPLETION_PART_CHARS),
        ...completion,
      });
    }
  }
}

function onClose(code, signal) {
  clearInterval(keepaliveTimer);
  clearTimeout(killTimer);
  releaseSlot(slot, runId);
  if (cancelled) {
    finish();
    return;
  }
  if (completion === undefined) {
    emit({
      event: 'error',
      code: 'no_result',
      message: stderrTail.trim() || `claude ended without a result (exit ${code ?? signal})`,
    });
  }
  emit({ event: 'settled', exit_code: code, signal: signal ?? null });
  finish();
}

function startRun(request) {
  const { workspace, task, model, requested } = parseRequest(request);
  if (!isTrustedWorkspace(workspace)) {
    throw new RemoteError('workspace_not_trusted', 'the workspace is not on the trusted list of this host');
  }
  const mode = permissionAtMost(requested, readCeiling());
  const id = randomUUID();
  runId = id;
  slot = acquireSlot(grant, { pid: process.pid, id, started: new Date().toISOString(), workspace });
  if (slot === undefined) {
    throw new RemoteError('grant_limit', `this grant already has ${REMOTE_SLOT_LIMIT} runs in progress`);
  }
  emit({ event: 'accepted', id, permission_mode: mode });

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', mode, '--permission-prompts', 'none'];
  if (model !== undefined) args.push('--model', model);
  child = spawn('claude', args, {
    cwd: workspace,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  emit({ event: 'waiting' });
  keepaliveTimer = setInterval(() => emit({ event: 'keepalive' }), KEEPALIVE_MS);

  child.stdin.on('error', () => {});
  child.stdin.end(task);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    let newline = stdoutBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!droppingLine) handleClaudeLine(line);
      droppingLine = false;
      newline = stdoutBuffer.indexOf('\n');
    }
    if (stdoutBuffer.length > CLAUDE_LINE_CAP_CHARS) {
      stdoutBuffer = '';
      droppingLine = true;
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
  });
  child.on('error', (error) => {
    releaseSlot(slot, runId);
    fail('claude_unavailable', error.message);
  });
  child.on('close', onClose);
}

/**
 * The attention overview of this host, from the OMC CLI that sits beside scripts/. It runs in the home directory and keeps
 * no run slot. It leads its own process group, so a timeout, an oversized output or a closed connection stops the CLI and
 * what it started. Its output goes out in parts like a completion, then `settled`.
 */
function sendOverview() {
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'cli.cjs');
  const chunks = [];
  let bytes = 0;
  let failure;
  const stop = (reason) => {
    failure ??= reason;
    signalChild('SIGKILL');
    child.stdout.destroy();
  };
  child = spawn(process.execPath, [cli, 'attention', '--agents', '--json', '--exclude-off-record'], {
    cwd: homedir(),
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const timer = setTimeout(() => stop(`the attention command did not end within ${OVERVIEW_TIMEOUT_MS / 1000} s`), OVERVIEW_TIMEOUT_MS);
  child.stdout.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > OVERVIEW_MAX_BYTES) stop(`the attention output is larger than ${OVERVIEW_MAX_BYTES / (1024 * 1024)} MB`);
    else chunks.push(chunk);
  });
  child.on('error', (error) => {
    clearTimeout(timer);
    fail('overview_failed', error.message);
  });
  // 'close' comes after the CLI has exited and its output is closed, so the whole output is in chunks by then.
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    clearTimeout(killTimer);
    if (cancelled) {
      finish();
      return;
    }
    if (failure !== undefined) {
      fail('overview_failed', failure);
      return;
    }
    if (code !== 0) {
      fail('overview_failed', `the attention command ended with ${code === null ? `signal ${signal}` : `exit ${code}`}`);
      return;
    }
    const stdout = Buffer.concat(chunks).toString('utf8');
    const parts = Math.max(1, Math.ceil(stdout.length / COMPLETION_PART_CHARS));
    for (let part = 0; part < parts; part += 1) {
      emit({
        event: 'overview',
        part,
        parts,
        text: stdout.slice(part * COMPLETION_PART_CHARS, (part + 1) * COMPLETION_PART_CHARS),
      });
    }
    emit({ event: 'settled' });
    finish();
  });
}

function handleRequest(line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    fail('bad_request', 'the request line is not JSON');
    return;
  }
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    fail('bad_request', 'the request must be a JSON object');
    return;
  }
  if (request.op === 'status') {
    emit({ event: 'status', free: freeSlots(grant), limit: REMOTE_SLOT_LIMIT });
    finish();
    return;
  }
  const op = request.op ?? 'task';
  if (!REMOTE_OPS.includes(op)) {
    fail('unsupported_op', 'this runner does not know the operation');
    return;
  }
  try {
    if (!allowedOps(grant).includes(op)) {
      fail('op_not_allowed', 'the grant does not allow ' + op);
      return;
    }
    if (op === 'overview') sendOverview();
    else startRun(request);
  } catch (error) {
    if (error instanceof RemoteError) fail(error.code, error.message);
    else fail('internal', error instanceof Error ? error.message : String(error));
  }
}

process.stdin.setEncoding('utf8');
let input = '';
process.stdin.on('data', (chunk) => {
  if (requestSeen) return;
  input += chunk;
  if (Buffer.byteLength(input) > MAX_REQUEST_BYTES) {
    requestSeen = true;
    fail('bad_request', 'the request is larger than 64 KB');
    return;
  }
  const newline = input.indexOf('\n');
  if (newline === -1) return;
  requestSeen = true;
  handleRequest(input.slice(0, newline));
});

// Before the request, the end of stdin is a failed request. After it, the end of stdin is the caller going away.
function onStdinGone() {
  if (!requestSeen) {
    requestSeen = true;
    fail('bad_request', 'stdin ended before a request line');
    return;
  }
  cancel();
}
process.stdin.on('end', onStdinGone);
process.stdin.on('close', onStdinGone);
process.stdin.on('error', onStdinGone);

process.on('SIGTERM', cancel);
