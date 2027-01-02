/* global process, setTimeout, URL */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  herdrAuthorityPath,
  herdrSeqPath,
  nextSeq,
  reportHerdrHook,
  reportHerdrLifecycle,
  rollupTeamState,
  sanitizeMessage,
} from '../../scripts/lib/herdr-bridge.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';

const SCRIPTS_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'scripts');
// The hook entry point's seq lock limits (scripts/lib/herdr-bridge.mjs HOOK_SEQ_LOCK).
const HOOK_LOCK_FOR_TEST = { attempts: 3, busyTimeoutMs: 20, processProbeTimeoutMs: 50, overallTimeoutMs: 100 };
const REPORT_SCRIPT = join(SCRIPTS_DIR, 'herdr-report.mjs');
// The reasons herdr-bridge.mjs gives when no report was sent because a lock was not taken (SEQ_LOCK_BUSY_REASON, AUTHORITY_LOCK_BUSY_REASON).
// The seq reason also covers a lock that could not be verified, so a skip means the lock was not taken, not necessarily that it was busy.
const LOCK_BUSY_REASONS = ['seq lock busy: no report sent', 'authority lock busy: no report sent'];
// herdr-report.mjs prints nothing when it skips a report, so this script runs the same call and writes the outcome to stdout.
// It writes OUTCOME_READY to stderr just before the call, so a test knows the report has started.
const OUTCOME_READY = 'ready';
// The transport limit is wide so a slow start of the fake binary cannot turn into ok: false. The 5 s hook limit is tested on herdr-report.mjs.
const OUTCOME_TRANSPORT_TIMEOUT_MS = 30_000;
// The lock holder is killed this long after the report call starts: inside the 500 ms the standalone seq lock wait allows.
const RELEASE_AFTER_READY_MS = 150;
const BRIDGE_URL = pathToFileURL(join(SCRIPTS_DIR, 'lib', 'herdr-bridge.mjs')).href;
const OUTCOME_SCRIPT = [
  `import { reportHerdrLifecycle } from ${JSON.stringify(BRIDGE_URL)};`,
  'const chunks = [];',
  'for await (const chunk of process.stdin) chunks.push(chunk);',
  'const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));',
  `process.stderr.write("${OUTCOME_READY}\\n");`,
  `const outcome = await reportHerdrLifecycle(data.hook_event_name, data, process.env, { timeoutMs: ${OUTCOME_TRANSPORT_TIMEOUT_MS} });`,
  'process.stdout.write(JSON.stringify(outcome));',
].join('\n');
const PANE_ENV = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', OMC_HERDR_BRIDGE: '1' };
const HOOK_TEST_TIMEOUT_MS = 60_000;

let dir;
let stateRoot;
let argvLog;
let bin;

// A fake Herdr binary: records each invocation's argv on one line.
function writeFakeBin() {
  argvLog = join(dir, 'argv.log');
  bin = join(dir, 'herdr');
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${argvLog}'\n`);
  chmodSync(bin, 0o755);
}

function readRawArgv() {
  return existsSync(argvLog) ? readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean) : [];
}

// The seq value is a timestamp-scale number, so readArgv shows it as N; readSeqs returns the values.
function readArgv() {
  return readRawArgv().map((line) => line.replace(/--seq \d+/, '--seq N'));
}

// The authority records under a state root: one file per pane in adapters/herdr/authority/.
function authorityRecords(root = stateRoot) {
  return authorityRecordsIn(join(root, 'adapters', 'herdr', 'authority'));
}

function authorityRecordsIn(dirPath) {
  if (!existsSync(dirPath)) return [];
  return readdirSync(dirPath)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dirPath, name), 'utf8')));
}

// The authority records under every herdr state directory below `root`, for a hook whose state root the test does not name.
function authorityRecordsUnder(root) {
  if (!existsSync(root)) return [];
  return herdrStateDirs(root).flatMap((herdr) => authorityRecordsIn(join(herdr, 'authority')));
}

// Writes one authority record the way the bridge lays it out: one file per pane.
function writeAuthorityRecord(record, root = stateRoot) {
  const dirPath = join(root, 'adapters', 'herdr', 'authority');
  mkdirSync(dirPath, { recursive: true });
  writeFileSync(join(dirPath, `${record.pane_id.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`), JSON.stringify(record));
}

// Hold a state-file lock in another process, as a concurrent hook does, until release kills it. A killed holder leaves its lock
// behind, as a crashed hook does, so the next taker has to recover it.
async function holdLockInAnotherProcess(filePath) {
  const stateLockUrl = pathToFileURL(join(SCRIPTS_DIR, 'lib', 'state-lock.mjs')).href;
  const script = `import { acquireStateFileLockSync } from ${JSON.stringify(stateLockUrl)};\n`
    + `const lock = acquireStateFileLockSync(${JSON.stringify(filePath)}, 1);\n`
    + "if (!lock) process.exit(2);\nprocess.stdout.write('locked\\n');\nsetInterval(() => {}, 1000);\n";
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  // Taken right after spawn, so the exit event cannot be missed. Every release call returns this same promise.
  const exited = new Promise((resolve) => { child.once('exit', () => resolve()); });
  await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('locked')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`lock holder exited before taking the lock (code ${code})`)));
  });
  return {
    release: () => {
      // A process killed by a signal keeps exitCode null and sets signalCode, so both must be checked before killing.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return exited;
    },
  };
}

function readSeqs() {
  return readRawArgv().map((line) => Number(/--seq (\d+)/.exec(line)?.[1]));
}

// Runs OUTCOME_SCRIPT with one hook payload; resolves with the exit code and the outcome it printed.
// onReady runs once, when the script has started its report call.
function runOutcomeProcess(payload, env, onReady) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', OUTCOME_SCRIPT], { cwd: dir, env });
    let stdout = '';
    let stderr = '';
    let ready = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (!ready && onReady && stderr.includes(OUTCOME_READY)) {
        ready = true;
        onReady();
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        resolve({ code, outcome: JSON.parse(stdout) });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

// A peer closes its end mid-request (a report cut off by its hook timeout, or a child that exits first), so the server side can fail
// with ECONNRESET or EPIPE. Those two are expected; any other socket error is rethrown, so it still fails the test.
const PEER_CLOSE_CODES = new Set(['ECONNRESET', 'EPIPE']);

// Registers an accepted connection: its errors are handled, and it leaves `connections` once closed, so a test can destroy the rest.
function trackConnection(socket, connections) {
  connections.add(socket);
  socket.on('error', (error) => {
    if (!PEER_CLOSE_CODES.has(error.code)) throw error;
  });
  socket.on('close', () => connections.delete(socket));
}

function listenSocket(onRequest) {
  const path = join(dir, 'herdr.sock');
  const connections = new Set();
  const server = createServer((socket) => {
    trackConnection(socket, connections);
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const request = JSON.parse(line);
        onRequest(request);
        socket.write(`${JSON.stringify({ id: request.id, result: {} })}\n`);
        newline = buffer.indexOf('\n');
      }
    });
  });
  return new Promise((resolve) => server.listen(path, () => resolve({
    path,
    close: () => {
      for (const socket of connections) socket.destroy();
      return new Promise((done) => server.close(done));
    },
  })));
}

// Variables a developer pane sets for its own Herdr and OMC: a test must not route its reports to the real socket or change the owner.
const AMBIENT_HERDR_ENV = ['HERDR_SOCKET_PATH', 'OMC_TEAM_WORKER', 'OMC_SESSION_OWNER_PID'];
let savedAmbient;

// A child environment with the ambient Herdr variables removed; the test then adds its own.
function isolatedEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of AMBIENT_HERDR_ENV) delete env[key];
  return env;
}

beforeEach(() => {
  savedAmbient = Object.fromEntries(AMBIENT_HERDR_ENV.map((key) => [key, process.env[key]]));
  for (const key of AMBIENT_HERDR_ENV) delete process.env[key];
  dir = mkdtempSync(join(tmpdir(), 'omc-herdr-'));
  stateRoot = join(dir, 'omc');
  mkdirSync(stateRoot, { recursive: true });
  writeFakeBin();
});

// The end-of-session worker that session-end.mjs detaches writes into the fixture until its manifest is terminal. The producer grace
// is the only delay that is shortened here; 30 s is far above a normal run.
const SESSION_END_JOB_TIMEOUT_MS = 30_000;
// The producer grace is read from the environment only under NODE_ENV test (cleanup-manifest.ts).
const SESSION_END_EXTRA_ENV = { NODE_ENV: 'test', OMC_SESSION_END_TEST_PRODUCER_GRACE_MS: '25' };

// Waits until the worker of a session-end.mjs run has released its job: phase complete and no owner (cleanup-manifest.ts isManifestTerminal).
async function waitForSessionEndJob(sessionId) {
  const manifest = join(dir, 'omc-state', 'non-git', 'state', 'session-end-jobs', `${sessionId}.json`);
  const deadline = Date.now() + SESSION_END_JOB_TIMEOUT_MS;
  let job = null;
  while (Date.now() < deadline) {
    try { job = JSON.parse(readFileSync(manifest, 'utf8')); } catch { job = null; }
    if (job?.phase === 'complete' && job.owner === null) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`session-end job did not complete: phase=${job?.phase ?? 'missing'} owner=${job?.owner === null ? 'none' : 'held'}`);
}

afterEach(async () => {
  for (const key of AMBIENT_HERDR_ENV) {
    if (savedAmbient[key] === undefined) delete process.env[key];
    else process.env[key] = savedAmbient[key];
  }
  // A detached worker can still write into the fixture for a moment: async rm retries ENOTEMPTY (session-end-process-exit.test.ts).
  await rm(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 25 });
});

describe('herdr lifecycle bridge: CLI transport', () => {
  it('reports working, idle, then releases with ordered seq values', async () => {
    const env = { ...PANE_ENV, HERDR_BIN_PATH: bin };
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's1' }, env, { stateRoot });
    await reportHerdrLifecycle('Stop', { cwd: dir, blocking: false }, env, { stateRoot });
    await reportHerdrLifecycle('SessionEnd', { cwd: dir }, env, { stateRoot });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state working --seq N',
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
      'pane release-agent w1:p1 --source omc:runtime --seq N',
    ]);
  });

  it('reports blocked for a permission notification', async () => {
    const env = { ...PANE_ENV, HERDR_BIN_PATH: bin };
    await reportHerdrLifecycle('Notification', { cwd: dir, notification_type: 'permission_prompt' }, env, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('sends a Notification message bounded and redacted on the CLI transport', async () => {
    const message = `open /home/u/p/secret.txt key sk-abcdefghijklmnop1234 ${'x'.repeat(300)}`;
    await reportHerdrLifecycle('Notification', { cwd: dir, notification_type: 'permission_prompt', message }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    const line = readRawArgv()[0];
    const sent = line.slice(line.indexOf('--message ') + '--message '.length);
    expect(sent).toContain('[path]');
    expect(sent).not.toContain('/home/u');
    expect(sent).not.toContain('abcdefghijklmnop1234');
    expect(sent.length).toBeLessThanOrEqual(120);
  });

  it('sends no message for an event other than a Notification', async () => {
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, message: 'hello there' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readRawArgv()[0]).not.toContain('--message');
  });

  it('does nothing outside a Herdr pane', async () => {
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { HERDR_BIN_PATH: bin, HERDR_PANE_ID: 'w1:p1', HERDR_ENV: '1' }, { stateRoot });
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { ...PANE_ENV, HERDR_PANE_ID: '%3', HERDR_BIN_PATH: bin }, { stateRoot });
    expect(existsSync(argvLog)).toBe(false);
  });

  it('never runs a PATH-resolved herdr, even when its directory is on PATH', async () => {
    const pathBefore = process.env.PATH;
    process.env.PATH = `${dir}${delimiter}${pathBefore ?? ''}`;
    let outcome;
    try {
      outcome = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: 'herdr' }, { stateRoot });
    } finally {
      process.env.PATH = pathBefore;
    }
    expect(outcome.ok).toBe(false);
    expect(existsSync(argvLog)).toBe(false);
  });

  it('never runs a relative path to an existing herdr', async () => {
    // The fake binary exists, reached from the test's working directory by a relative path: a refusal must not run it.
    const outcome = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: relative(process.cwd(), bin) }, { stateRoot });
    expect(outcome.ok).toBe(false);
    expect(existsSync(argvLog)).toBe(false);
  });

  it('keeps the persisted seq and does not throw when the binary fails', async () => {
    const failing = join(dir, 'failing-herdr');
    writeFileSync(failing, '#!/bin/sh\nexit 1\n');
    chmodSync(failing, 0o755);
    const started = Date.now();
    const outcome = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: failing }, { stateRoot });
    expect(outcome.ok).toBe(false);
    const persisted = JSON.parse(readFileSync(join(stateRoot, 'adapters', 'herdr', 'seq', 'omc-runtime.json'), 'utf8'));
    expect(persisted.seq).toBeGreaterThanOrEqual(started);
  });

  it('gives each of 20 concurrent hook processes a distinct seq or a recorded lock-busy skip', async () => {
    const stateDir = join(dir, 'state-dir');
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    let results;
    try {
      results = await Promise.all(Array.from({ length: 20 }, () => runOutcomeProcess(
        { hook_event_name: 'Notification', notification_type: 'permission_prompt', cwd: dir },
        isolatedEnv({ ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_STATE_DIR: stateDir }),
      )));
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }
    expect(results.map((result) => result.code)).toEqual(Array(20).fill(0));
    const sent = [];
    for (const { outcome } of results) {
      if (outcome.skipped) {
        expect(LOCK_BUSY_REASONS).toContain(outcome.reason);
      } else {
        expect(outcome).toMatchObject({ attempted: true, ok: true });
        sent.push(outcome.seq);
      }
    }
    // The fake Herdr binary logs one line per report that reached it; a run where every report was skipped fails here.
    expect(sent.length).toBeGreaterThan(0);
    const seqs = readSeqs();
    expect(seqs).toHaveLength(sent.length);
    expect([...seqs].sort((a, b) => a - b)).toEqual([...sent].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  }, 60_000);

  it('sends a standalone report when the seq lock holder is killed during its wait', async () => {
    const stateDir = join(dir, 'state-dir');
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    let seqPath;
    try {
      seqPath = herdrSeqPath(await resolveOmcStateRoot(dir));
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }
    // Another process holds the seq lock while the report starts. It is killed RELEASE_AFTER_READY_MS after the report call starts
    // and leaves the lock behind, so a report that waits takes the lock over and sends, and one that gives up at once is skipped.
    const holder = await holdLockInAnotherProcess(seqPath);
    try {
      const { code, outcome } = await runOutcomeProcess(
        { hook_event_name: 'Notification', notification_type: 'permission_prompt', cwd: dir },
        isolatedEnv({ ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_STATE_DIR: stateDir }),
        () => { setTimeout(() => { void holder.release(); }, RELEASE_AFTER_READY_MS); },
      );
      expect(code).toBe(0);
      expect(outcome).toMatchObject({ attempted: true, ok: true });
      expect(readSeqs()).toEqual([outcome.seq]);
    } finally {
      await holder.release();
    }
  }, 60_000);

  it('keeps a developer pane socket out of the concurrent report processes', async () => {
    const requests = [];
    const { path, close } = await listenSocket((request) => requests.push(request));
    const stateDir = join(dir, 'state-dir');
    const previous = { socket: process.env.HERDR_SOCKET_PATH, state: process.env.OMC_STATE_DIR };
    process.env.HERDR_SOCKET_PATH = path;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      const children = Array.from({ length: 3 }, () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [REPORT_SCRIPT], {
          cwd: dir,
          env: isolatedEnv({ ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_STATE_DIR: stateDir }),
        });
        child.on('error', reject);
        child.on('exit', (code) => resolve(code));
        child.stdin.end(JSON.stringify({ hook_event_name: 'Notification', notification_type: 'permission_prompt', cwd: dir }));
      }));
      expect(await Promise.all(children)).toEqual([0, 0, 0]);
    } finally {
      if (previous.socket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = previous.socket;
      if (previous.state === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous.state;
      await close();
    }
    expect(requests).toHaveLength(0);
    expect(readSeqs()).toHaveLength(3);
  }, 60_000);

  it('releases the pane when a legacy workflow state file is older than two hours', async () => {
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    const stale = join(stateRoot, 'state', 'ralph-state.json');
    writeFileSync(stale, JSON.stringify({ active: true }));
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(stale, threeHoursAgo, threeHoursAgo);
    await reportHerdrLifecycle('SessionEnd', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()).toEqual(['pane release-agent w1:p1 --source omc:runtime --seq N']);
  });

  it('reports idle without releasing while a ralph run is active', async () => {
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    writeFileSync(join(stateRoot, 'state', 'ralph-state.json'), JSON.stringify({ active: true }));
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, reason: 'clear' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  });

  it('reports idle without releasing while the session-scoped ralph run is active', async () => {
    const scoped = join(stateRoot, 'state', 'sessions', 's1');
    mkdirSync(scoped, { recursive: true });
    writeFileSync(join(scoped, 'ralph-state.json'), JSON.stringify({ active: true }));
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, session_id: 's1', reason: 'clear' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  });

  it('releases the pane for a session id that escapes the session directory', async () => {
    // State at <state root>/outside would be read by a hand-built <state root>/state/sessions/../../outside path.
    mkdirSync(join(stateRoot, 'outside'), { recursive: true });
    writeFileSync(join(stateRoot, 'outside', 'ralph-state.json'), JSON.stringify({ active: true }));
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, session_id: '../../outside', reason: 'clear' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()).toEqual(['pane release-agent w1:p1 --source omc:runtime --seq N']);
  });

  it('releases the pane when the session exits, even while a ralph run is active', async () => {
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    writeFileSync(join(stateRoot, 'state', 'ralph-state.json'), JSON.stringify({ active: true }));
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, reason: 'prompt_input_exit' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()).toEqual(['pane release-agent w1:p1 --source omc:runtime --seq N']);
  });
});

describe('herdr lifecycle bridge: nested sessions', () => {
  it('reports nothing for a non-interactive session that inherits the pane of its parent', async () => {
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }, { stateRoot });
    expect(readArgv()).toEqual([]);
    expect(authorityRecords()).toEqual([]);
  });

  it('reports for the interactive terminal session, whose entry point is cli', async () => {
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, CLAUDE_CODE_ENTRYPOINT: 'cli' }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
  });
});

describe('herdr lifecycle bridge: seq store', () => {
  it('returns within the hook budget while another process holds the seq lock', async () => {
    const seqPath = herdrSeqPath(stateRoot);
    mkdirSync(dirname(seqPath), { recursive: true });
    const lockModule = pathToFileURL(join(SCRIPTS_DIR, 'lib', 'state-lock.mjs')).href;
    // A live holder: it takes the seq lock and keeps it for the whole test.
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `import { withStateFileLockSync } from ${JSON.stringify(lockModule)};
withStateFileLockSync(process.argv[1], () => { console.log('held'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000); });`, seqPath]);
    let holderError = '';
    holder.stderr.on('data', (chunk) => { holderError += chunk; });
    try {
      await new Promise((resolve, reject) => {
        holder.stdout.once('data', resolve);
        holder.once('error', reject);
        holder.once('exit', (code) => reject(new Error(`lock holder exited with ${code}: ${holderError}`)));
      });
      // The hook entry point: its report waits for the seq lock inside the hook budget.
      const previous = { ...process.env };
      Object.assign(process.env, { ...PANE_ENV, HERDR_BIN_PATH: bin });
      const started = Date.now();
      try {
        await reportHerdrHook('UserPromptSubmit', { cwd: dir }, { stateRoot });
      } finally {
        for (const key of Object.keys(PANE_ENV).concat(['HERDR_BIN_PATH'])) {
          if (previous[key] === undefined) delete process.env[key];
          else process.env[key] = previous[key];
        }
      }
      expect(Date.now() - started).toBeLessThan(400);
    } finally {
      holder.kill('SIGKILL');
    }
  }, 30_000);

  it('issues no seq while the lock is held, so two contended calls in one millisecond never share a value', () => {
    // A directory where the lock file goes: the lock is never acquired.
    const lockPath = `${herdrSeqPath(stateRoot)}.mutation.lock`;
    mkdirSync(lockPath, { recursive: true });
    expect(nextSeq(stateRoot, undefined, HOOK_LOCK_FOR_TEST)).toBeNull();
    expect(nextSeq(stateRoot, undefined, HOOK_LOCK_FOR_TEST)).toBeNull();
    rmSync(lockPath, { recursive: true, force: true });
    const next = nextSeq(stateRoot);
    expect(next).toBeGreaterThanOrEqual(Date.now() - 60_000);
  });

  it('sends no report with an unpersisted seq while the seq lock is held', async () => {
    const lockPath = `${herdrSeqPath(stateRoot)}.mutation.lock`;
    mkdirSync(lockPath, { recursive: true });
    const outcome = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot, seqLock: HOOK_LOCK_FOR_TEST });
    expect(outcome.ok).toBe(false);
    expect(readRawArgv()).toEqual([]);
  });
});

describe('herdr lifecycle bridge: socket transport', () => {
  it('uses the socket and not the binary when the socket accepts the request', async () => {
    const requests = [];
    const { path, close } = await listenSocket((request) => requests.push(request));
    try {
      const env = { ...PANE_ENV, HERDR_SOCKET_PATH: path, HERDR_BIN_PATH: bin };
      const outcome = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, env, { stateRoot });
      expect(outcome.ok).toBe(true);
    } finally {
      await close();
    }
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('pane.report_agent');
    expect(requests[0].params).toMatchObject({
      pane_id: 'w1:p1',
      source: 'omc:runtime',
      agent: 'claude',
      state: 'working',
      seq: expect.any(Number),
    });
    expect(existsSync(argvLog)).toBe(false);
  });

  it('falls back to the binary when nothing listens on the socket', async () => {
    const env = { ...PANE_ENV, HERDR_SOCKET_PATH: join(dir, 'missing.sock'), HERDR_BIN_PATH: bin };
    const outcome = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, env, { stateRoot });
    expect(outcome.ok).toBe(true);
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state working --seq N',
    ]);
  });

  it('sends a Notification message bounded and redacted on the socket transport', async () => {
    const requests = [];
    const { path, close } = await listenSocket((request) => requests.push(request));
    const message = `open /home/u/p/secret.txt key sk-abcdefghijklmnop1234 ${'x'.repeat(300)}`;
    try {
      await reportHerdrLifecycle('Notification', { cwd: dir, notification_type: 'permission_prompt', message }, { ...PANE_ENV, HERDR_SOCKET_PATH: path }, { stateRoot });
    } finally {
      await close();
    }
    const sent = requests[0].params.message;
    expect(sent).toContain('[path]');
    expect(sent).not.toContain('/home/u');
    expect(sent).not.toContain('abcdefghijklmnop1234');
    expect(sent.length).toBeLessThanOrEqual(120);
  });

  it('opens no connection outside a Herdr pane', async () => {
    let connections = 0;
    const sockets = new Set();
    const server = createServer((socket) => {
      connections += 1;
      trackConnection(socket, sockets);
    });
    const path = join(dir, 'idle.sock');
    await new Promise((resolve) => server.listen(path, resolve));
    try {
      await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { HERDR_SOCKET_PATH: path, HERDR_PANE_ID: '%3', HERDR_ENV: '1' }, { stateRoot });
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
    expect(connections).toBe(0);
  });
});

describe('herdr lifecycle bridge: hook budget', () => {
  it('reports within the hook budget when the state root lookup takes longer than the budget', async () => {
    // The plugin's dist module takes 2.5 s to load, so the state root lookup alone outlasts the 2 s hook budget.
    // The report goes over the in-process socket. A CLI call would spend the budget on spawning a process, and the report's own state
    // locks and fsyncs can outlast a tight budget on a loaded runner: reportHerdrHook then returns null before the report is answered
    // (scripts/lib/herdr-bridge.mjs reportHerdrHook). The 2 s budget leaves the report that room while the lookup still outlasts it.
    const plugin = join(dir, 'slow-plugin');
    mkdirSync(join(plugin, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(plugin, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(plugin, 'dist', 'lib', 'worktree-paths.js'), `await new Promise((resolve) => setTimeout(resolve, 2500));\nexport function getOmcRoot() {\n  return ${JSON.stringify(stateRoot)};\n}\n`);
    const requests = [];
    const { path, close } = await listenSocket((request) => requests.push(request));
    const previous = { ...process.env };
    Object.assign(process.env, { ...PANE_ENV, HERDR_SOCKET_PATH: path, HERDR_BIN_PATH: bin, CLAUDE_PLUGIN_ROOT: plugin });
    let outcome;
    try {
      outcome = await reportHerdrHook('UserPromptSubmit', { cwd: dir }, { budgetMs: 2000 });
    } finally {
      for (const key of Object.keys(PANE_ENV).concat(['HERDR_SOCKET_PATH', 'HERDR_BIN_PATH', 'CLAUDE_PLUGIN_ROOT'])) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      await close();
    }
    expect(outcome?.ok).toBe(true);
    expect(requests.map((request) => request.method)).toEqual(['pane.report_agent']);
    expect(existsSync(argvLog)).toBe(false);
  });

  it('returns within the hook budget when the binary hangs', async () => {
    const hanging = join(dir, 'hanging-herdr');
    writeFileSync(hanging, '#!/bin/sh\nsleep 5\n');
    chmodSync(hanging, 0o755);
    const previous = { ...process.env };
    Object.assign(process.env, { ...PANE_ENV, HERDR_BIN_PATH: hanging });
    const started = Date.now();
    try {
      await reportHerdrHook('UserPromptSubmit', { cwd: dir }, { stateRoot, budgetMs: 250 });
    } finally {
      for (const key of Object.keys(PANE_ENV).concat(['HERDR_BIN_PATH'])) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
    expect(Date.now() - started).toBeLessThan(1500);
  });

});

describe('herdr lifecycle bridge: authority and team rollup', () => {
  it('replaces an authority record whose owner pid is dead on SessionStart', async () => {
    writeAuthorityRecord({ pane_id: 'w9:p9', source: 'omc:runtime', owner_pid: 4194303, acquired_at: 'x', updated_at: 'x' });
    await reportHerdrLifecycle('SessionStart', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(authorityRecords().map((record) => record.pane_id)).toEqual(['w1:p1']);
    expect(authorityRecords()[0].owner_pid).not.toBe(4194303);
    expect(authorityRecords()[0].acquired_at).not.toBe('x');
  });

  it('clears an authority record whose owner pid is dead even when the report fails on SessionStart', async () => {
    writeAuthorityRecord({ pane_id: 'w9:p9', source: 'omc:runtime', owner_pid: 4194303, acquired_at: 'x', updated_at: 'x' });
    const failing = join(dir, 'failing-herdr');
    writeFileSync(failing, '#!/bin/sh\nexit 1\n');
    chmodSync(failing, 0o755);
    await reportHerdrLifecycle('SessionStart', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: failing }, { stateRoot });
    expect(authorityRecords().map((record) => record.pane_id)).not.toContain('w9:p9');
  });

  it('keeps the authority record of a live owner when its report fails on SessionStart', async () => {
    writeAuthorityRecord({ pane_id: 'w9:p9', source: 'omc:runtime', owner_pid: process.pid, acquired_at: 'x', updated_at: 'x' });
    const failing = join(dir, 'failing-herdr');
    writeFileSync(failing, '#!/bin/sh\nexit 1\n');
    chmodSync(failing, 0o755);
    await reportHerdrLifecycle('SessionStart', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: failing }, { stateRoot });
    expect(authorityRecords()).toEqual([expect.objectContaining({ pane_id: 'w9:p9', owner_pid: process.pid })]);
  });

  it('sends no report when the pane authority lock is held elsewhere', async () => {
    const stamp = new Date(Date.now() - 60 * 1000).toISOString();
    writeAuthorityRecord({ pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: process.pid, session_id: 's1', seq: 1, acquired_at: stamp, updated_at: stamp });
    const lockHolder = await holdLockInAnotherProcess(herdrAuthorityPath(stateRoot, 'w1:p1'));
    const env = { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: String(process.pid) };
    try {
      const result = await reportHerdrLifecycle(
        'SessionStart',
        { cwd: dir, session_id: 's2' },
        env,
        { stateRoot, seqLock: { attempts: 2, busyTimeoutMs: 5, processProbeTimeoutMs: 10, overallTimeoutMs: 30 } },
      );
      expect(result).toEqual(expect.objectContaining({ ok: false, skipped: true }));
      expect(result.reason).toContain('authority lock');
      expect(readArgv()).toEqual([]);
      expect(authorityRecords()).toEqual([expect.objectContaining({ pane_id: 'w1:p1', session_id: 's1' })]);
    } finally {
      await lockHolder.release();
    }
    // Once the lock is free, the next report hands the pane to s2 and its SessionEnd releases it.
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's2' }, env, { stateRoot });
    expect(authorityRecords()).toEqual([expect.objectContaining({ pane_id: 'w1:p1', session_id: 's2' })]);
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, session_id: 's2', reason: 'other' }, env, { stateRoot });
    expect(authorityRecords()).toEqual([]);
  });

  it('restores the previous authority record when a newer report fails', async () => {
    const stamp = new Date(Date.now() - 60 * 1000).toISOString();
    writeAuthorityRecord({ pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: process.pid, session_id: 's1', seq: 1, acquired_at: stamp, updated_at: stamp });
    const failing = join(dir, 'failing-herdr');
    writeFileSync(failing, '#!/bin/sh\nexit 1\n');
    chmodSync(failing, 0o755);
    const result = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's2' }, { ...PANE_ENV, HERDR_BIN_PATH: failing, OMC_SESSION_OWNER_PID: String(process.pid) }, { stateRoot });
    expect(result.ok).toBe(false);
    expect(authorityRecords()).toEqual([expect.objectContaining({ pane_id: 'w1:p1', session_id: 's1', seq: 1 })]);
  });

  it('does not let an earlier in-flight report overwrite a newer session claim', async () => {
    const stamp = new Date(Date.now() - 60 * 1000).toISOString();
    writeAuthorityRecord({ pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: process.pid, session_id: 's2', seq: Date.now() + 1_000_000, acquired_at: stamp, updated_at: stamp });
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: String(process.pid) }, { stateRoot });
    expect(authorityRecords()).toEqual([expect.objectContaining({ pane_id: 'w1:p1', session_id: 's2' })]);
  });

  it('records the report sequence and session on a newer claim', async () => {
    const stamp = new Date(Date.now() - 60 * 1000).toISOString();
    writeAuthorityRecord({ pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: process.pid, session_id: 's2', seq: 1, acquired_at: stamp, updated_at: stamp });
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: String(process.pid) }, { stateRoot });
    const record = authorityRecords()[0];
    expect(record.session_id).toBe('s1');
    expect(record.seq).toBeGreaterThan(1);
  });

  it('keeps the record of its session when a Stop without a session id reports the pane', async () => {
    const owner = { OMC_SESSION_OWNER_PID: String(process.pid) };
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, ...owner }, { stateRoot });
    // A skipped or non-JSON Stop reaches the bridge with no session id.
    await reportHerdrLifecycle('Stop', { cwd: dir, blocking: false }, { ...PANE_ENV, HERDR_BIN_PATH: bin, ...owner }, { stateRoot });
    expect(authorityRecords()).toEqual([expect.objectContaining({ pane_id: 'w1:p1', session_id: 's1' })]);
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, session_id: 's1', reason: 'other' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, ...owner }, { stateRoot });
    expect(authorityRecords()).toEqual([]);
  });

  it('keeps one record per pane, so two sessions in two panes do not rewrite each other\'s record', async () => {
    const stamp = new Date(Date.now() - 60 * 1000).toISOString();
    writeAuthorityRecord({ pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: process.pid, session_id: 's1', acquired_at: stamp, updated_at: stamp });
    const owner = { OMC_SESSION_OWNER_PID: String(process.pid) };
    const other = { ...PANE_ENV, HERDR_PANE_ID: 'w2:p2', HERDR_BIN_PATH: bin, ...owner };
    const first = { ...PANE_ENV, HERDR_BIN_PATH: bin, ...owner };
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's2' }, other, { stateRoot });
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's1' }, first, { stateRoot });
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's2' }, other, { stateRoot });
    const records = authorityRecords();
    expect(records.map((record) => record.pane_id)).toEqual(['w1:p1', 'w2:p2']);
    expect(records.find((record) => record.pane_id === 'w1:p1')?.session_id).toBe('s1');
  });

  it('releases only the pane whose session ends, and keeps the record of another pane', async () => {
    const owner = { OMC_SESSION_OWNER_PID: String(process.pid) };
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's2' }, { ...PANE_ENV, HERDR_PANE_ID: 'w2:p2', HERDR_BIN_PATH: bin, ...owner }, { stateRoot });
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, ...owner }, { stateRoot });
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, session_id: 's1', reason: 'other' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, ...owner }, { stateRoot });
    expect(authorityRecords().map((record) => record.pane_id)).toEqual(['w2:p2']);
  });

  it('does not release a pane that the next session has already claimed', async () => {
    const stamp = new Date(Date.now() - 60 * 1000).toISOString();
    writeAuthorityRecord({ pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: process.pid, session_id: 's2', acquired_at: stamp, updated_at: stamp });
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, session_id: 's1', reason: 'prompt_input_exit' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    // The stale SessionEnd neither sends a release nor clears the new session's record.
    expect(readArgv()).toEqual([]);
    expect(authorityRecords()).toEqual([expect.objectContaining({ pane_id: 'w1:p1', session_id: 's2' })]);
  });

  it('does not report idle for a workflow-preserving SessionEnd after the next session claimed the pane', async () => {
    const stamp = new Date(Date.now() - 60 * 1000).toISOString();
    writeAuthorityRecord({ pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: process.pid, session_id: 's2', acquired_at: stamp, updated_at: stamp });
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    writeFileSync(join(stateRoot, 'state', 'ralph-state.json'), JSON.stringify({ active: true }));
    await reportHerdrLifecycle('SessionEnd', { cwd: dir, session_id: 's1', reason: 'clear' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    // The active workflow keeps the successor's pane, so the stale idle report must be skipped as well.
    expect(readArgv()).toEqual([]);
    expect(authorityRecords()).toEqual([expect.objectContaining({ pane_id: 'w1:p1', session_id: 's2' })]);
  });

  // A team of the session, in the layout the team runtime writes: manifest.json names the leader session and tasks/<id>.json carry the
  // task statuses. The runtime writes no phase-state.json, so a team with no task records yet still rolls up.
  function writeTeam(team, { leaderSession = 's1', createdAt = '2026-12-19T10:00:00Z', tasks = [{ id: '1', status: 'in_progress' }] } = {}) {
    const teamDir = join(stateRoot, 'state', 'team', team);
    mkdirSync(join(teamDir, 'tasks'), { recursive: true });
    writeFileSync(join(teamDir, 'manifest.json'), JSON.stringify({ name: team, leader: { session_id: leaderSession }, created_at: createdAt, workers: [] }));
    tasks.forEach((task, index) => writeFileSync(join(teamDir, 'tasks', `task-${index + 1}.json`), JSON.stringify(task)));
    return teamDir;
  }

  function writeWorker(teamDir, name, status, { member = true } = {}) {
    if (member) {
      const manifestPath = join(teamDir, 'manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const workers = Array.isArray(manifest.workers) ? manifest.workers : [];
      if (!workers.some((worker) => worker?.name === name)) {
        workers.push({ name });
        writeFileSync(manifestPath, JSON.stringify({ ...manifest, workers }));
      }
    }
    mkdirSync(join(teamDir, 'workers', name), { recursive: true });
    writeFileSync(join(teamDir, 'workers', name, 'status.json'), JSON.stringify(status));
  }

  function writeTeamModeActive() {
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    writeFileSync(join(stateRoot, 'state', 'team-state.json'), JSON.stringify({ active: true }));
  }

  it('rolls a team with no task records up, without a phase file', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('fresh', { tasks: [] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(existsSync(join(teamDir, 'phase-state.json'))).toBe(false);
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('does not roll up a team whose failed task still has retries left as over', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('fixing', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'failed', metadata: { retryCount: 0, maxRetries: 3 } }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('does not roll up a team whose failed task has no retry metadata as over', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('fixing-default', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'failed' }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('does not roll up a team with an unreadable task record, which counts as open', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('unreadable', { tasks: [{ id: '1', status: 'completed' }] });
    mkdirSync(join(teamDir, 'tasks'), { recursive: true });
    writeFileSync(join(teamDir, 'tasks', '2.json'), '{not json');
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('rolls a team with one user-blocked worker up to blocked', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('t1');
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    writeWorker(teamDir, 'w2', { state: 'working', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('does not roll up a team that belongs to another session', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('other', { leaderSession: 's2' });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
  });

  it('does not roll up a finished team', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('done', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'completed', metadata: { permanentlyFailed: false } }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
  });

  it('with OMC_TEAM_PHASE_STRICT_FAILURES=1, a team whose only failure is permanent is over', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('strict-permanent', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'completed', metadata: { permanentlyFailed: true } }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_TEAM_PHASE_STRICT_FAILURES: '1' }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
    expect(readArgv()[0]).not.toContain('--state blocked');
  });

  it('with OMC_TEAM_PHASE_STRICT_FAILURES=1, a failed task with retries left still keeps the team open', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('strict-fixing', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'failed', metadata: { retryCount: 0, maxRetries: 3 } }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_TEAM_PHASE_STRICT_FAILURES: '1' }, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('with OMC_TEAM_PHASE_STRICT_FAILURES=1, a failed task without retry metadata is over', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('strict-fixing-default', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'failed' }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_TEAM_PHASE_STRICT_FAILURES: '1' }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
    expect(readArgv()[0]).not.toContain('--state blocked');
  });

  it('with OMC_TEAM_PHASE_STRICT_FAILURES=1, a non-numeric maxRetries leaves a failed task with no retries, as phase-controller reads it', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('strict-string-max', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'failed', metadata: { maxRetries: '3' } }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_TEAM_PHASE_STRICT_FAILURES: '1' }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
    expect(readArgv()[0]).not.toContain('--state blocked');
  });

  it('with OMC_TEAM_PHASE_STRICT_FAILURES=1, a non-numeric retryCount counts as 0, so a failed task keeps the team open', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('strict-string-retry', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'failed', metadata: { retryCount: '3', maxRetries: 3 } }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_TEAM_PHASE_STRICT_FAILURES: '1' }, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('without OMC_TEAM_PHASE_STRICT_FAILURES, a team whose only failure is permanent stays open', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('lenient-permanent', { tasks: [{ id: '1', status: 'completed' }, { id: '2', status: 'completed', metadata: { permanentlyFailed: true } }] });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('does not count a worker status written before its team started', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('t2', { createdAt: '2026-12-19T10:00:00Z' });
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-01T00:00:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
  });

  it('ignores a removed worker whose status directory remains after scale-down', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('t1');
    writeWorker(teamDir, 'w1', { state: 'idle', updated_at: '2026-12-19T10:05:00Z' });
    // w2 was force-scaled down: its status directory remains, but the manifest no longer lists it.
    writeWorker(teamDir, 'w2', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' }, { member: false });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
    expect(readArgv()[0]).not.toContain('--state blocked');
  });

  it('does not roll up inside a team worker, which reports its own pane', async () => {
    writeTeamModeActive();
    const teamDir = writeTeam('t1');
    writeWorker(teamDir, 'w1', { state: 'blocked', reason: 'waiting for user approval', updated_at: '2026-12-19T10:05:00Z' });
    await reportHerdrLifecycle('PostToolUse', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_TEAM_WORKER: 't1/w2' }, { stateRoot });
    expect(readArgv()[0]).toContain('--state working');
  });

  it('rolls up to working while a worker is active and none waits on the user', () => {
    const rollup = rollupTeamState({
      workers: [{ id: 'a', state: 'working' }, { id: 'b', state: 'blocked', blockedOnUser: false }],
    });
    expect(rollup.state).toBe('working');
    expect(rollupTeamState({ workers: [{ id: 'a', state: 'done' }] }).state).toBe('idle');
  });

  it('records the Claude Code process as the owner, from OMC_SESSION_OWNER_PID', async () => {
    await reportHerdrLifecycle('SessionStart', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: '424242' }, { stateRoot });
    expect(authorityRecords().map((record) => record.owner_pid)).toEqual([424242]);
  });

  it('keeps a live session pane when a nested session with the inherited cli entrypoint reports into it', async () => {
    await reportHerdrLifecycle('SessionStart', { cwd: dir, session_id: 'parent' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: String(process.pid) }, { stateRoot });
    // The nested claude -p has its own owner process (the parent process here stands in for it) and a different session id.
    const nested = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir, session_id: 'nested' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: String(process.ppid), CLAUDE_CODE_ENTRYPOINT: 'cli' }, { stateRoot });
    expect(nested).toMatchObject({ attempted: false, skipped: true, reason: 'pane owned by another live session' });
    expect(authorityRecords().map((record) => record.session_id)).toEqual(['parent']);
    expect(readArgv()).toHaveLength(1);
  });

  it('lets the successor of a /clear in the same owner process report into the pane', async () => {
    await reportHerdrLifecycle('SessionStart', { cwd: dir, session_id: 'before-clear' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: String(process.pid) }, { stateRoot });
    const successor = await reportHerdrLifecycle('SessionStart', { cwd: dir, session_id: 'after-clear', source: 'clear' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: String(process.pid) }, { stateRoot });
    expect(successor.skipped).toBe(false);
    expect(authorityRecords().map((record) => record.session_id)).toEqual(['after-clear']);
  });

  it.skipIf(process.platform === 'win32')('takes over a pane whose recorded owner pid now belongs to another process', async () => {
    // The record's owner_start does not match the live process with that pid: the pid was reused, so the owner is gone.
    writeAuthorityRecord({ pane_id: 'w1:p1', source: 'omc:runtime', owner_pid: process.ppid, owner_start: '1', session_id: 'old', seq: 1 });
    const successor = await reportHerdrLifecycle('SessionStart', { cwd: dir, session_id: 'new' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: String(process.pid) }, { stateRoot });
    expect(successor.skipped).toBe(false);
    expect(authorityRecords().map((record) => record.session_id)).toEqual(['new']);
  });

  it('falls back to the parent process as owner when OMC_SESSION_OWNER_PID is not a pid', async () => {
    await reportHerdrLifecycle('SessionStart', { cwd: dir, session_id: 's1' }, { ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_SESSION_OWNER_PID: '1' }, { stateRoot });
    expect(authorityRecords().map((record) => record.owner_pid)).toEqual([process.ppid]);
  });
});

// The environment of a hook run: the developer's environment without the variables that reach the bridge or Jev, unless the test
// names them in extraEnv. The bridge is on unless `switchOn` is false.
function hookEnv({ switchOn = true, extraEnv = {} } = {}) {
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    ...PANE_ENV,
    HERDR_BIN_PATH: bin,
    OMC_STATE_DIR: join(dir, 'omc-state'),
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_CONFIG_HOME: join(home, '.config'),
    OMC_HOOK_BACKGROUND_CHILD: '1',
    ...extraEnv,
  };
  if (!switchOn) delete env.OMC_HERDR_BRIDGE;
  // A variable the test passes in extraEnv is its own choice and stays; the rest of the developer's environment is removed.
  const inheritedJev = Object.keys(env).filter((key) => key.startsWith('OMC_JEV') || key === 'TYPESAFE_API_KEY');
  for (const key of [...AMBIENT_HERDR_ENV, 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_CODE_ENTRYPOINT', 'DISABLE_OMC', 'OMC_SKIP_HOOKS', ...inheritedJev]) {
    if (!Object.hasOwn(extraEnv, key)) delete env[key];
  }
  return env;
}

// Runs one real hook script (see hookEnv for the environment). The payload is the stdin, unless `rawStdin` replaces it. `anchored`
// makes the test directory a workspace anchor (a .git directory). `holdStdin` leaves stdin open, so only the hook's own timeout ends it.
function runHookScript(script, payload, { switchOn = true, extraEnv = {}, anchored = false, rawStdin, holdStdin = false } = {}) {
  if (anchored) mkdirSync(join(dir, '.git'), { recursive: true });
  const env = hookEnv({ switchOn, extraEnv });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SCRIPTS_DIR, script)], { cwd: dir, env });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout }));
    if (!holdStdin) child.stdin.end(rawStdin ?? JSON.stringify({ cwd: dir, ...payload }));
  });
}

// The last line of a hook's stdout is its JSON output.
function hookOutput(stdout) {
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

// Every directory named herdr under an adapters directory below `root`: the bridge's state.
function herdrStateDirs(root) {
  const found = [];
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = join(path, entry.name);
      if (entry.name === 'herdr' && path.endsWith('adapters')) found.push(child);
      else walk(child);
    }
  };
  walk(root);
  return found;
}

describe('herdr lifecycle bridge: call sites in the real hook scripts (switch on)', () => {
  it('keyword-detector reports working on UserPromptSubmit', async () => {
    await runHookScript('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'plain request' });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state working --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('post-tool-verifier reports working on PostToolUse', async () => {
    await runHookScript('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo ok' },
      tool_response: { stdout: 'ok', stderr: '', interrupted: false, isImage: false },
    });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state working --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('session-start reports idle on a startup, which waits for the first prompt', async () => {
    await runHookScript('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' }, { anchored: true });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('session-start reports working on a compaction, which runs mid-turn', async () => {
    await runHookScript('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 's1', source: 'compact' }, { anchored: true });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state working --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('hook side effects stay in the sandbox home, not the developer home', async () => {
    const realStats = join(homedir(), '.claude', '.session-stats.json');
    const realHistory = join(homedir(), '.bash_history');
    const snapshot = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
    const before = [snapshot(realStats), snapshot(realHistory)];
    await runHookScript('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo sandbox-probe' },
      tool_response: { stdout: 'ok', stderr: '', interrupted: false, isImage: false },
    });
    expect([snapshot(realStats), snapshot(realHistory)]).toEqual(before);
  }, HOOK_TEST_TIMEOUT_MS);

  it('session-start records the owner from OMC_SESSION_OWNER_PID, as run.cjs sets it for the hook', async () => {
    await runHookScript('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' }, {
      anchored: true,
      extraEnv: { OMC_SESSION_OWNER_PID: '424242' },
    });
    expect(authorityRecordsUnder(join(dir, 'omc-state')).map((record) => record.owner_pid)).toEqual([424242]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('session-start reports nothing and writes no bridge state outside a workspace anchor', async () => {
    await runHookScript('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' });
    expect(readArgv()).toEqual([]);
    expect(existsSync(join(dir, 'omc-state')) ? herdrStateDirs(join(dir, 'omc-state')) : []).toEqual([]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('no hook script does any bridge work with the switch unset', async () => {
    const payload = { hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'echo ok' }, tool_response: { stdout: 'ok', stderr: '', interrupted: false, isImage: false } };
    for (const script of ['keyword-detector.mjs', 'post-tool-verifier.mjs', 'session-start.mjs', 'persistent-mode.mjs', 'permission-handler.mjs', 'herdr-report.mjs']) {
      await runHookScript(script, payload, { switchOn: false });
      expect(existsSync(argvLog), script).toBe(false);
    }
    // session-end.mjs runs last: its detached worker writes into the fixture until its job is complete, so the run waits for it.
    await runHookScript('session-end.mjs', { hook_event_name: 'SessionEnd', session_id: 's1', reason: 'other' }, { switchOn: false, extraEnv: SESSION_END_EXTRA_ENV });
    await waitForSessionEndJob('s1');
    expect(existsSync(argvLog), 'session-end.mjs').toBe(false);
    expect(herdrStateDirs(dir)).toEqual([]);
  }, 240_000);

  it('the Herdr report of a SessionEnd comes after the wiki seal and the bootstrap', () => {
    const source = readFileSync(join(SCRIPTS_DIR, 'session-end.mjs'), 'utf8');
    const report = source.indexOf("reportHerdrHook('SessionEnd'");
    expect(report).toBeGreaterThan(source.indexOf('sealWikiManifest('));
    expect(report).toBeGreaterThan(source.indexOf('publishSessionEndBootstrap('));
  });

  it('session-end releases the pane on SessionEnd when no workflow is active', async () => {
    await runHookScript('session-end.mjs', { hook_event_name: 'SessionEnd', session_id: 's1', reason: 'other' }, { extraEnv: SESSION_END_EXTRA_ENV });
    await waitForSessionEndJob('s1');
    expect(readArgv()).toEqual(['pane release-agent w1:p1 --source omc:runtime --seq N']);
  }, HOOK_TEST_TIMEOUT_MS);

  it('persistent-mode reports working when its Stop output blocks the stop', async () => {
    // An active ralph loop without a session id blocks the stop; the bridge reads the block as working.
    const stateDir = join(dir, 'omc-state', 'non-git', 'state');
    mkdirSync(stateDir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(stateDir, 'ralph-state.json'), JSON.stringify({
      active: true,
      iteration: 1,
      max_iterations: 10,
      started_at: now,
      last_checked_at: now,
      prompt: 'finish the task',
    }));
    const { stdout } = await runHookScript('persistent-mode.mjs', { hook_event_name: 'Stop' });
    expect(hookOutput(stdout).decision).toBe('block');
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state working --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('persistent-mode reports idle when its Stop output lets the stop through', async () => {
    const { stdout } = await runHookScript('persistent-mode.mjs', { hook_event_name: 'Stop' });
    expect(hookOutput(stdout).decision).toBeUndefined();
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('persistent-mode reports idle when OMC_SKIP_HOOKS switches it off', async () => {
    await runHookScript('persistent-mode.mjs', { hook_event_name: 'Stop' }, { extraEnv: { OMC_SKIP_HOOKS: 'persistent-mode' } });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('persistent-mode reports idle when its stdin is not JSON', async () => {
    await runHookScript('persistent-mode.mjs', {}, { rawStdin: 'not json' });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('persistent-mode reports idle when its safety timeout ends the hook before stdin arrives', async () => {
    await runHookScript('persistent-mode.mjs', {}, { holdStdin: true, extraEnv: { OMC_PERSISTENT_MODE_TIMEOUT_MS: '300' } });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('persistent-mode emits one answer when the safety timer fires while the Herdr report is pending', async () => {
    // Active Ralph state: if the pending Stop work finishes during the report it would emit a block answer.
    const stateDir = join(dir, 'omc-state', 'non-git', 'state');
    mkdirSync(stateDir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(stateDir, 'ralph-state.json'), JSON.stringify({
      active: true,
      iteration: 1,
      max_iterations: 10,
      started_at: now,
      last_checked_at: now,
      prompt: 'finish the task',
    }));
    // The socket answers after 180 ms: the 30 ms safety timer fires first, and the Stop work completes in between.
    const path = join(dir, 'slow.sock');
    const sockets = new Set();
    const server = createServer((socket) => {
      trackConnection(socket, sockets);
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          const request = JSON.parse(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          setTimeout(() => socket.write(`${JSON.stringify({ id: request.id, result: {} })}\n`), 180);
          newline = buffer.indexOf('\n');
        }
      });
    });
    await new Promise((resolve) => server.listen(path, resolve));
    try {
      const child = spawn(process.execPath, [join(SCRIPTS_DIR, 'persistent-mode.mjs')], {
        cwd: dir,
        env: hookEnv({ extraEnv: { OMC_PERSISTENT_MODE_TIMEOUT_MS: '30', HERDR_SOCKET_PATH: path } }),
      });
      let stdout = '';
      let sent = false;
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => {
        if (sent || !String(chunk).includes('Safety timeout reached')) return;
        sent = true;
        child.stdin.write(JSON.stringify({ cwd: dir, hook_event_name: 'Stop' }));
        child.stdin.end();
      });
      child.stdin.on('error', () => {});
      await new Promise((resolve) => child.on('exit', resolve));
      expect(sent).toBe(true);
      const lines = stdout.trim().split('\n').filter(Boolean);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toEqual({ continue: true, suppressOutput: true });
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }, HOOK_TEST_TIMEOUT_MS);

  it('permission-handler reports blocked for a Bash permission the user decides', async () => {
    await runHookScript('permission-handler.mjs', {
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
    });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state blocked --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('permission-handler reports nothing for a command it auto-allows', async () => {
    const { stdout } = await runHookScript('permission-handler.mjs', {
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { command: 'gh pr view 12' },
    });
    expect(hookOutput(stdout).hookSpecificOutput?.decision?.behavior).toBe('allow');
    expect(readArgv()).toEqual([]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('herdr-report ends within its 5 s hook limit when the socket never answers, and falls back to the CLI', async () => {
    const path = join(dir, 'silent.sock');
    const sockets = new Set();
    const server = createServer((socket) => {
      trackConnection(socket, sockets);
    });
    await new Promise((resolve) => server.listen(path, resolve));
    const started = Date.now();
    try {
      await runHookScript('herdr-report.mjs', { hook_event_name: 'Notification', notification_type: 'idle_prompt' }, { extraEnv: { HERDR_SOCKET_PATH: path } });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(readArgv()).toEqual([
        'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
      ]);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 15_000);

  it('herdr-report reports idle on an idle Notification when the user registers it', async () => {
    await runHookScript('herdr-report.mjs', { hook_event_name: 'Notification', notification_type: 'idle_prompt' });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);
});

describe('herdr lifecycle bridge: hook environment', () => {
  it('leaves the developer\'s Jev variables and Typesafe key out of a hook run, unless the test names them', () => {
    const names = ['OMC_JEV', 'OMC_JEV_ENDPOINT', 'TYPESAFE_API_KEY'];
    const saved = Object.fromEntries(names.map((key) => [key, process.env[key]]));
    Object.assign(process.env, { OMC_JEV: 'all:active', OMC_JEV_ENDPOINT: 'https://jev.example', TYPESAFE_API_KEY: 'key' });
    try {
      const env = hookEnv();
      for (const key of names) expect(env).not.toHaveProperty(key);
      expect(hookEnv({ extraEnv: { OMC_JEV: 'compaction' } }).OMC_JEV).toBe('compaction');
    } finally {
      for (const key of names) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});

describe('herdr lifecycle bridge: call-site guards', () => {
  // Every hook script that loads the bridge does so only under the switch, so a removed guard fails here, not on every tool call.
  it('loads the bridge only under the OMC_HERDR_BRIDGE switch at each call site', () => {
    const sites = [];
    for (const file of readdirSync(SCRIPTS_DIR).filter((name) => name.endsWith('.mjs'))) {
      const lines = readFileSync(join(SCRIPTS_DIR, file), 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (!line.includes("import('./lib/herdr-bridge.mjs')")) return;
        const nearby = lines.slice(Math.max(0, index - 2), index + 1).some((text) => text.includes('OMC_HERDR_BRIDGE'));
        const earlyReturn = /OMC_HERDR_BRIDGE !== '1'\)\s*return/.test(lines.slice(0, index).join('\n'));
        sites.push({ file, guarded: nearby || earlyReturn });
      });
    }
    expect(sites.map((site) => site.file).sort()).toHaveLength(7);
    expect(sites.filter((site) => !site.guarded)).toEqual([]);
  });
});

describe('herdr lifecycle bridge: message sanitizing', () => {
  it('collapses whitespace and caps the length', () => {
    expect(sanitizeMessage('  line one\n\n line   two ')).toBe('line one line two');
    expect(sanitizeMessage('x'.repeat(300))?.length).toBeLessThanOrEqual(120);
    expect(sanitizeMessage('   ')).toBeUndefined();
  });

  it('redacts absolute paths and secrets', () => {
    const cleaned = sanitizeMessage('read /home/user/projects/app/secret.txt with key sk-abcdefghijklmnop1234');
    expect(cleaned).not.toContain('/home/user');
    expect(cleaned).not.toContain('abcdefghijklmnop1234');
  });
});
