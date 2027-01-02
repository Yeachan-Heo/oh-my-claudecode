/* global process */
// The remote end of remote_task and of the remote worker operations. ssh runs this as the forced command of an authorized key:
//   command="node .../remote-serve.mjs --grant NAME",restrict,pty
// It reads one JSON request line from stdin, checks the workspace against this host's trusted list, lowers the
// permission mode to this host's ceiling, takes one of the grant's run slots and runs `claude -p` in the workspace.
// Its `op` is task (the default), overview, or a worker operation (worker_*). task and overview need their permission in
// remote-grants.json; a worker operation needs the worker permission, and no other permission grants it.
// A worker operation answers with NDJSON events. Its modules live in dist/team, so the built package is needed for them:
// remote-host-probe.js (probe), remote-host.js (prepare and files), remote-host-run.js (start and state),
// remote-host-stop.js (stop) and remote-host-sync.js (sync). worker_put reads the bytes after its request line as its body, and writes
// them to a staged file before the module places them. worker_sync reads the bytes after its request line and the rest of stdin as
// its lines; its end is the end of stdin, and the agent it serves keeps running.
// `worker-attach <worker_id>` in SSH_ORIGINAL_COMMAND attaches a terminal to the worker's tmux session.
// remote-grants.json in the config root lists what each grant may run.
// It writes NDJSON events to stdout. The caller keeps stdin open while the run lasts; closing stdin stops the run.
// Event names and limits follow docs/design/2026-12-02-cross-instance-sub-sessions.md of qwen-code (Apache-2.0).

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { createReadStream, createWriteStream, existsSync, rmSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';
import { PassThrough } from 'stream';
import { pipeline } from 'stream/promises';
import { isatty } from 'tty';
import { fileURLToPath, pathToFileURL } from 'url';
import {
  GRANT_PATTERN,
  PERMISSION_MODES,
  REMOTE_OPS,
  REMOTE_SLOT_LIMIT,
  RemoteError,
  WORKER_OPS,
  acquireSlot,
  allowedOps,
  freeSlots,
  isTrustedWorkspace,
  permissionAtMost,
  readCeiling,
  releaseSlot,
  remoteRoot,
} from './lib/remote-runs.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEEPALIVE_MS = 15_000;
const KILL_GRACE_MS = 1_000;
const SYNC_TICK_MS = 1_000;
const SYNC_STATE_MS = 15_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const STDERR_TAIL_CHARS = 2048;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;
const OVERVIEW_TIMEOUT_MS = 8_000;
const OVERVIEW_MAX_BYTES = 4 * 1024 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** The command the leader sends as SSH_ORIGINAL_COMMAND to attach to a worker. */
const ATTACH_COMMAND_PATTERN = /^worker-attach ([a-z0-9-]{1,128})$/;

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
// The operation of the request is a worker operation: its caller going away does not cancel it.
let workerOp = false;
// worker_put reads the bytes after its request line as its body. Other requests leave them unread.
let bodyWanted = false;
// The body of worker_put while its bytes go to their file: take(chunk) writes the next part, abort(error) ends it.
let body;
// The bytes after the request line that came before the body's file was open. Stdin is paused until then, so this is one chunk.
let earlyBody;
// The lines of worker_sync: the bytes after its request line, then the rest of stdin. Ending them ends the sync, not the agent.
let syncInput;
// Set when stdin ends. The end can come before the body's file is open, so takeBody checks it then: a body still short is refused.
let stdinEnded = false;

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
  endSyncInput();
  process.stdin.destroy();
}

function fail(code, message) {
  emit({ event: 'error', code, message });
  finish();
}

function failWith(error) {
  if (error instanceof RemoteError) fail(error.code, error.message);
  else fail('internal', error instanceof Error ? error.message : String(error));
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
  const cli = join(PACKAGE_ROOT, 'bridge', 'cli.cjs');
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

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The built module of the worker host. A build without it cannot run remote workers. */
async function loadBuilt(path) {
  if (!existsSync(path)) {
    throw new RemoteError('capability_unsupported', `this OMC install has no build (dist/team/${basename(path)}), so it cannot run remote workers`);
  }
  return import(pathToFileURL(path).href);
}

/** The agent of a worker: the OMC CLI of this install, run for the worker's directory. */
function agentCommandOf(workerId) {
  return {
    command: process.execPath,
    args: [join(PACKAGE_ROOT, 'bridge', 'cli.cjs'), 'team', 'remote-exec', join(remoteRoot(), 'remote-workers', workerId)],
  };
}

/** Ends the lines of worker_sync. The sync ends once it has read them; the agent it serves is not touched. */
function endSyncInput() {
  if (syncInput !== undefined && !syncInput.writableEnded) syncInput.end();
}

/**
 * Receives the bytes after a request line. They are the lines of worker_sync or the body of worker_put; other requests leave them unread.
 */
function receive(chunk) {
  if (syncInput !== undefined) {
    if (!syncInput.writableEnded && !syncInput.write(chunk)) {
      process.stdin.pause();
      syncInput.once('drain', () => process.stdin.resume());
    }
    return;
  }
  if (!bodyWanted) return;
  if (body === undefined) earlyBody = chunk;
  else body.take(chunk);
}

/**
 * Writes the next `size` bytes after the request line to `file`. Stdin is paused while the file takes a write, so the body is never
 * held whole in memory. Resolves once the file is closed with all of them. Rejects when stdin ends first or the file fails, and the
 * file is closed before the rejection, so the caller can remove it. Bytes after the body are left unread.
 */
function takeBody(size, file) {
  return new Promise((resolve, reject) => {
    const sink = createWriteStream(file, { flags: 'wx', mode: 0o600 });
    let left = size;
    let failure;
    const complete = () => {
      if (body === undefined) return;
      body = undefined;
      bodyWanted = false;
      process.stdin.pause();
      sink.end();
    };
    const take = (chunk) => {
      if (left === 0 || failure !== undefined) return;
      const part = chunk.length > left ? chunk.subarray(0, left) : chunk;
      left -= part.length;
      if (part.length > 0 && !sink.write(part)) {
        process.stdin.pause();
        sink.once('drain', () => {
          if (left > 0 && failure === undefined) process.stdin.resume();
        });
      }
      if (left === 0) complete();
    };
    const abort = (error) => {
      if (failure !== undefined) return;
      failure = error;
      body = undefined;
      bodyWanted = false;
      sink.destroy();
    };
    sink.on('error', abort);
    sink.on('close', () => (failure === undefined ? resolve() : reject(failure)));
    body = { take, abort };
    if (earlyBody !== undefined) {
      const chunk = earlyBody;
      earlyBody = undefined;
      take(chunk);
    }
    if (left === 0) complete();
    else if (stdinEnded) abort(new RemoteError('bad_request', 'the request ended before its body'));
    else if (body !== undefined && !sink.writableNeedDrain) process.stdin.resume();
  });
}

/**
 * Runs one worker operation. Each one writes its events, then ends the connection; the agents it starts keep running.
 * The caller may close stdin meanwhile; the operation still completes.
 */
async function runWorkerOp(op, request) {
  const workerId = request.worker_id;
  switch (op) {
    case 'worker_probe': {
      const host = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host-probe.js'));
      emit(await host.workerProbe({ ...request, grant }));
      break;
    }
    case 'worker_prepare': {
      // A spec that names another grant is another grant's worker, so it looks missing.
      if (isPlainObject(request.spec) && request.spec.grant !== undefined && request.spec.grant !== grant) {
        throw new RemoteError('worker_not_found', 'the spec names another grant');
      }
      const host = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host.js'));
      emit(await host.workerPrepare({ grant, worker_id: workerId, spec: request.spec }));
      break;
    }
    case 'worker_put': {
      const kind = request.kind;
      if (kind !== 'bundle' && kind !== 'file') throw new RemoteError('bad_request', 'kind must be bundle or file');
      const protocol = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-protocol.js'));
      const limit = kind === 'bundle' ? protocol.REMOTE_BUNDLE_MAX_BYTES : protocol.REMOTE_FILE_MAX_BYTES;
      const { size } = request;
      if (!Number.isSafeInteger(size) || size < 0) throw new RemoteError('bad_request', 'size must be a number of bytes');
      if (size > limit) {
        throw new RemoteError(kind === 'bundle' ? 'bundle_too_large' : 'file_too_large', 'the upload is larger than the host allows');
      }
      if (typeof request.sha256 !== 'string' || !SHA256_PATTERN.test(request.sha256)) {
        throw new RemoteError('bad_request', 'sha256 must be 64 lowercase hex digits');
      }
      if (kind === 'file' && typeof request.path !== 'string') throw new RemoteError('bad_request', 'path must be a string');
      const store = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host-store.js'));
      // A file goes to a prepared worker of this grant. A bundle comes before the spec, so only the worker id is checked first.
      if (kind === 'file') store.requireGrantSpec(workerId, grant);
      else store.readGrantSpec(workerId, grant);
      const staged = store.stagingPath();
      try {
        await takeBody(size, staged);
        const host = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host.js'));
        emit(await host.storeUpload({ grant, worker_id: workerId, kind, path: request.path, sha256: request.sha256, staged }));
      } catch (error) {
        rmSync(staged, { force: true });
        throw error;
      }
      break;
    }
    case 'worker_get': {
      const host = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host.js'));
      const opened = await host.openDownload({
        grant,
        worker_id: workerId,
        kind: request.kind,
        path: request.path,
        since: request.since,
      });
      // Nothing to send counts as sent: the leader has what there is.
      let sent = opened.file === null;
      try {
        emit({
          event: 'file',
          size: opened.size,
          sha256: opened.sha256,
          ...(opened.head === undefined ? {} : { head: opened.head }),
          ...(opened.file === null ? { missing: true } : {}),
        });
        if (opened.file !== null) {
          await pipeline(createReadStream(opened.file), process.stdout, { end: false });
          sent = true;
        }
      } finally {
        await opened.done(sent);
      }
      break;
    }
    case 'worker_state': {
      const host = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host-run.js'));
      emit(host.workerState(workerId, grant));
      break;
    }
    case 'worker_start': {
      if (typeof request.launch_attempt_id !== 'string') {
        throw new RemoteError('bad_request', 'launch_attempt_id must be a string');
      }
      for (const field of ['resume_session_id', 'expect_attempt_id']) {
        if (request[field] !== undefined && typeof request[field] !== 'string') {
          throw new RemoteError('bad_request', `${field} must be a string`);
        }
      }
      const host = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host-run.js'));
      emit(await host.workerStart({
        grant,
        worker_id: workerId,
        launch_attempt_id: request.launch_attempt_id,
        resume_session_id: request.resume_session_id,
        expect_attempt_id: request.expect_attempt_id,
        agent: agentCommandOf(workerId),
      }));
      break;
    }
    case 'worker_sync': {
      const host = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host-sync.js'));
      // Its lines go to stdout. It ends when its input ends, and the agent it serves keeps running.
      await host.runHostSync({
        grant,
        worker_id: workerId,
        input: syncInput,
        output: process.stdout,
        tickMs: SYNC_TICK_MS,
        stateMs: SYNC_STATE_MS,
      });
      break;
    }
    case 'worker_stop': {
      const host = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host-stop.js'));
      emit(await host.workerStop({ grant, worker_id: workerId, mode: request.mode, fetched_head: request.fetched_head }));
      break;
    }
    default:
      throw new RemoteError('unsupported_op', `this runner does not serve ${op} yet`);
  }
  finish();
}

/** Attaches the terminal to the tmux session of a worker of this grant. The worker keeps running when the terminal leaves. */
async function attachWorker(workerId) {
  try {
    if (!allowedOps(grant).includes('worker')) throw new RemoteError('op_not_allowed', 'the grant does not allow worker operations');
    const store = await loadBuilt(join(PACKAGE_ROOT, 'dist', 'team', 'remote-host-store.js'));
    store.requireGrantSpec(workerId, grant);
    if (!isatty(0) || !isatty(1)) throw new RemoteError('pty_required', 'worker-attach needs a terminal; connect with ssh -t');
  } catch (error) {
    process.exitCode = 1;
    failWith(error);
    return;
  }
  child = spawn('tmux', ['-L', 'omc-remote', 'attach-session', '-d', '-t', `=${workerId}`], { stdio: 'inherit', windowsHide: true });
  // A terminal that cannot be attached ends with an error, and its exit code says so; an exit after that error keeps the code.
  let attachFailed = false;
  child.on('error', (error) => {
    attachFailed = true;
    process.exitCode = 1;
    fail('attach_failed', error.message);
  });
  child.on('exit', (code) => {
    if (!attachFailed) process.exitCode = code ?? 1;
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
  const worker = WORKER_OPS.has(op);
  if (!worker && !REMOTE_OPS.includes(op)) {
    fail('unsupported_op', 'this runner does not know the operation');
    return;
  }
  try {
    // A worker operation needs the worker permission. The name of the operation never stands in for it.
    if (!allowedOps(grant).includes(worker ? 'worker' : op)) {
      fail('op_not_allowed', 'the grant does not allow ' + op);
      return;
    }
    if (worker) {
      workerOp = true;
      if (op === 'worker_put') {
        // Stdin waits until the body has a file to go to.
        bodyWanted = true;
        process.stdin.pause();
      }
      // The bytes after the request line are the first lines of the sync: they are kept for it, not lost.
      if (op === 'worker_sync') syncInput = new PassThrough();
      runWorkerOp(op, request).catch(failWith);
    } else if (op === 'overview') sendOverview();
    else startRun(request);
  } catch (error) {
    failWith(error);
  }
}

// Before the request, the end of stdin is a failed request. After it, the end of stdin is the caller going away.
function onStdinGone() {
  if (!requestSeen) {
    requestSeen = true;
    fail('bad_request', 'stdin ended before a request line');
    return;
  }
  stdinEnded = true;
  // A body that ends early is refused; its operation closes and removes the file it was writing.
  if (body !== undefined) {
    body.abort(new RemoteError('bad_request', 'the request ended before its body'));
    return;
  }
  // The leader closed worker_sync: the sync ends, and the agent it serves keeps running.
  if (syncInput !== undefined) {
    endSyncInput();
    return;
  }
  // A worker operation outlives its caller: the agent it started keeps running, so nothing is cancelled here.
  if (workerOp) return;
  cancel();
}

function readRequest() {
  let head = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    if (requestSeen) {
      receive(chunk);
      return;
    }
    head = Buffer.concat([head, chunk]);
    const newline = head.indexOf(0x0a);
    if (newline === -1 ? head.length > MAX_REQUEST_BYTES : newline > MAX_REQUEST_BYTES) {
      requestSeen = true;
      fail('bad_request', 'the request is larger than 64 KB');
      return;
    }
    if (newline === -1) return;
    requestSeen = true;
    const line = head.subarray(0, newline).toString('utf8');
    const rest = head.subarray(newline + 1);
    head = Buffer.alloc(0);
    handleRequest(line);
    receive(rest);
  });
  process.stdin.on('end', onStdinGone);
  process.stdin.on('close', onStdinGone);
  process.stdin.on('error', onStdinGone);
}

const attach = ATTACH_COMMAND_PATTERN.exec(process.env.SSH_ORIGINAL_COMMAND ?? '');
if (attach !== null) attachWorker(attach[1]).catch(failWith);
else readRequest();

process.on('SIGTERM', cancel);
