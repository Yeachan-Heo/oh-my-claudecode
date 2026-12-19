/* global process, URL */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  herdrSeqPath,
  nextSeq,
  reportHerdrHook,
  reportHerdrLifecycle,
  rollupTeamState,
  sanitizeMessage,
} from '../../scripts/lib/herdr-bridge.mjs';

const SCRIPTS_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'scripts');
const REPORT_SCRIPT = join(SCRIPTS_DIR, 'herdr-report.mjs');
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

function readSeqs() {
  return readRawArgv().map((line) => Number(/--seq (\d+)/.exec(line)?.[1]));
}

function listenSocket(onRequest) {
  const path = join(dir, 'herdr.sock');
  const server = createServer((socket) => {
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
  return new Promise((resolve) => server.listen(path, () => resolve({ server, path })));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-herdr-'));
  stateRoot = join(dir, 'omc');
  mkdirSync(stateRoot, { recursive: true });
  writeFakeBin();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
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

  it('does nothing outside a Herdr pane', async () => {
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { HERDR_BIN_PATH: bin, HERDR_PANE_ID: 'w1:p1', HERDR_ENV: '1' }, { stateRoot });
    await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { ...PANE_ENV, HERDR_PANE_ID: '%3', HERDR_BIN_PATH: bin }, { stateRoot });
    expect(existsSync(argvLog)).toBe(false);
  });

  it('never runs a PATH-resolved herdr and does not throw', async () => {
    const outcome = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: 'herdr' }, { stateRoot });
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

  it('gives 20 concurrent hook processes 20 distinct seq values', async () => {
    const stateDir = join(dir, 'state-dir');
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      const children = Array.from({ length: 20 }, () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [REPORT_SCRIPT], {
          cwd: dir,
          env: { ...process.env, ...PANE_ENV, HERDR_BIN_PATH: bin, OMC_STATE_DIR: stateDir },
        });
        child.on('error', reject);
        child.on('exit', (code) => resolve(code));
        child.stdin.end(JSON.stringify({ hook_event_name: 'Notification', notification_type: 'permission_prompt', cwd: dir }));
      }));
      expect(await Promise.all(children)).toEqual(Array(20).fill(0));
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }
    const seqs = readSeqs();
    expect(seqs).toHaveLength(20);
    expect(new Set(seqs).size).toBe(20);
  }, 60_000);

  it('reports idle without releasing while a ralph run is active', async () => {
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    writeFileSync(join(stateRoot, 'state', 'ralph-state.json'), JSON.stringify({ active: true }));
    await reportHerdrLifecycle('SessionEnd', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  });
});

describe('herdr lifecycle bridge: seq store', () => {
  it('gives a seq above the last one after a lock-contention fallback', () => {
    // A directory where the lock file goes: the lock is never acquired, so nextSeq takes its fallback.
    const lockPath = `${herdrSeqPath(stateRoot)}.mutation.lock`;
    mkdirSync(lockPath, { recursive: true });
    const started = Date.now();
    const fallback = nextSeq(stateRoot);
    rmSync(lockPath, { recursive: true, force: true });
    const next = nextSeq(stateRoot);
    expect(fallback).toBeGreaterThanOrEqual(started);
    expect(next).toBeGreaterThan(fallback);
  });
});

describe('herdr lifecycle bridge: socket transport', () => {
  it('uses the socket and not the binary when the socket accepts the request', async () => {
    const requests = [];
    const { server, path } = await listenSocket((request) => requests.push(request));
    try {
      const env = { ...PANE_ENV, HERDR_SOCKET_PATH: path, HERDR_BIN_PATH: bin };
      const outcome = await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, env, { stateRoot });
      expect(outcome.ok).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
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

  it('opens no connection outside a Herdr pane', async () => {
    let connections = 0;
    const server = createServer(() => { connections += 1; });
    const path = join(dir, 'idle.sock');
    await new Promise((resolve) => server.listen(path, resolve));
    try {
      await reportHerdrLifecycle('UserPromptSubmit', { cwd: dir }, { HERDR_SOCKET_PATH: path, HERDR_PANE_ID: '%3', HERDR_ENV: '1' }, { stateRoot });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(connections).toBe(0);
  });
});

describe('herdr lifecycle bridge: hook budget', () => {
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
    mkdirSync(join(stateRoot, 'adapters', 'herdr'), { recursive: true });
    const authorityPath = join(stateRoot, 'adapters', 'herdr', 'authority.json');
    writeFileSync(authorityPath, JSON.stringify({ pane_id: 'w9:p9', source: 'omc:runtime', owner_pid: 4194303, acquired_at: 'x', updated_at: 'x' }));
    await reportHerdrLifecycle('SessionStart', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    const record = JSON.parse(readFileSync(authorityPath, 'utf8'));
    expect(record.owner_pid).not.toBe(4194303);
    expect(record.pane_id).toBe('w1:p1');
  });

  it('rolls a team with one user-blocked worker up to blocked', async () => {
    mkdirSync(join(stateRoot, 'state', 'team', 't1', 'workers', 'w1'), { recursive: true });
    mkdirSync(join(stateRoot, 'state', 'team', 't1', 'workers', 'w2'), { recursive: true });
    writeFileSync(join(stateRoot, 'state', 'team-state.json'), JSON.stringify({ active: true }));
    writeFileSync(join(stateRoot, 'state', 'team', 't1', 'workers', 'w1', 'status.json'), JSON.stringify({ state: 'blocked', reason: 'waiting for user approval', updated_at: 'x' }));
    writeFileSync(join(stateRoot, 'state', 'team', 't1', 'workers', 'w2', 'status.json'), JSON.stringify({ state: 'working', updated_at: 'x' }));
    await reportHerdrLifecycle('PostToolUse', { cwd: dir }, { ...PANE_ENV, HERDR_BIN_PATH: bin }, { stateRoot });
    expect(readArgv()[0]).toContain('--state blocked');
  });

  it('rolls up to working while a worker is active and none waits on the user', () => {
    const rollup = rollupTeamState({
      workers: [{ id: 'a', state: 'working' }, { id: 'b', state: 'blocked', blockedOnUser: false }],
    });
    expect(rollup.state).toBe('working');
    expect(rollupTeamState({ workers: [{ id: 'a', state: 'done' }], runTerminal: true }).state).toBe('idle');
  });
});

// Runs one real hook script with the bridge switched on. The payload is the stdin; the state root is under the test directory.
function runHookScript(script, payload) {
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
  };
  for (const key of ['CLAUDE_PLUGIN_ROOT', 'DISABLE_OMC', 'OMC_SKIP_HOOKS', 'HERDR_SOCKET_PATH']) delete env[key];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SCRIPTS_DIR, script)], { cwd: dir, env });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify({ cwd: dir, ...payload }));
  });
}

// The last line of a hook's stdout is its JSON output.
function hookOutput(stdout) {
  return JSON.parse(stdout.trim().split('\n').at(-1));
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
    await runHookScript('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 's1', source: 'startup' });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);

  it('session-start reports working on a compaction, which runs mid-turn', async () => {
    await runHookScript('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 's1', source: 'compact' });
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

  it('session-end releases the pane on SessionEnd when no workflow is active', async () => {
    await runHookScript('session-end.mjs', { hook_event_name: 'SessionEnd', session_id: 's1', reason: 'other' });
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

  it('herdr-report reports idle on an idle Notification when the user registers it', async () => {
    await runHookScript('herdr-report.mjs', { hook_event_name: 'Notification', notification_type: 'idle_prompt' });
    expect(readArgv()).toEqual([
      'pane report-agent w1:p1 --source omc:runtime --agent claude --state idle --seq N',
    ]);
  }, HOOK_TEST_TIMEOUT_MS);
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
