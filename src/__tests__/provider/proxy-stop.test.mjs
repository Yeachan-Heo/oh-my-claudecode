/* global process */
// Stopping the local provider proxy: a server that a signal cannot reach (EPERM) is still alive, so its state
// files stay and the stop is not reported as done. The signals to the server are mocked; the server itself is a
// real child process, so that its state reads as a live proxy. No other pid is signalled.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commandStart, commandStop, pidGone, stopServer } from '../../../scripts/provider/provider-proxy.mjs';

const spawnGuard = vi.hoisted(() => ({ refuse: false }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawn: (...args) => {
      if (spawnGuard.refuse) throw new Error('start must not spawn a server');
      return actual.spawn(...args);
    },
  };
});

const realKill = process.kill;
const errorWithCode = (code) => Object.assign(new Error(code), { code });
const STATE_FILES = ['proxy.pid', 'proxy.port', 'proxy.target'];
const OWN_TARGET = 'https://a.example';

// A real process whose command line carries the proxy marker tokens, so the state file reads as a live server.
function startFakeServer() {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'provider-proxy', '_serve'], { stdio: 'ignore' });
}

// A real process that answers GET /health with a document whose request values differ from the ones start is given, so start
// must replace it. It prints ready once it listens.
function startHealthServer(port) {
  const script = "require('node:http').createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ translation: '', values: 'other-values', limit: 4 })); }).listen(Number(process.argv[3]), '127.0.0.1', () => process.stdout.write('ready\\n'));";
  return spawn(process.execPath, ['-e', script, 'provider-proxy', '_serve', String(port)], { stdio: ['ignore', 'pipe', 'ignore'] });
}

function freePort() {
  return new Promise((done) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

function writeState(dir, pid, port = 8787) {
  writeFileSync(join(dir, 'proxy.pid'), String(pid));
  writeFileSync(join(dir, 'proxy.port'), String(port));
  writeFileSync(join(dir, 'proxy.target'), OWN_TARGET);
}

// Signals to the fake server get the answer of `answer(signal)`; any other pid goes to the real kill.
function answerSignalsTo(pid, answer) {
  return vi.spyOn(process, 'kill').mockImplementation((target, signal) => (
    target === pid ? answer(signal) : realKill.call(process, target, signal)
  ));
}

function captureOutput() {
  const out = { stdout: '', stderr: '' };
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    out.stdout += text;
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    out.stderr += text;
    return true;
  });
  return out;
}

describe.skipIf(process.platform === 'win32')('provider proxy: stop keeps a server it cannot signal', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pidGone: only ESRCH means the process is gone; EPERM means it is alive', () => {
    const kill = vi.spyOn(process, 'kill');
    try {
      kill.mockImplementation(() => { throw errorWithCode('EPERM'); });
      expect(pidGone(4242)).toBe(false);
      kill.mockImplementation(() => { throw errorWithCode('ESRCH'); });
      expect(pidGone(4242)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  it('stopServer: a server that still answers keeps its state files and is not reported stopped; a gone one loses them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-stop-'));
    try {
      for (const name of STATE_FILES) writeFileSync(join(dir, name), '1');
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw errorWithCode('EPERM'); });
      try {
        expect(await stopServer(dir, { pid: 4242 })).toBe(false);
      } finally {
        kill.mockRestore();
      }
      expect(STATE_FILES.every((name) => existsSync(join(dir, name)))).toBe(true);

      const gone = vi.spyOn(process, 'kill').mockImplementation(() => { throw errorWithCode('ESRCH'); });
      try {
        expect(await stopServer(dir, { pid: 4242 })).toBe(true);
      } finally {
        gone.mockRestore();
      }
      expect(STATE_FILES.some((name) => existsSync(join(dir, name)))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  it('stop command: a server the signals cannot reach fails with a message on stderr and keeps its state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-stop-cmd-'));
    const server = startFakeServer();
    try {
      writeState(dir, server.pid);
      answerSignalsTo(server.pid, () => { throw errorWithCode('EPERM'); });
      const out = captureOutput();

      expect(await commandStop(dir)).toBe(1);
      expect(out.stderr).toContain(`pid=${server.pid} is still running after the stop`);
      expect(out.stdout).not.toContain('stopped');
      expect(STATE_FILES.every((name) => existsSync(join(dir, name)))).toBe(true);
    } finally {
      server.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('stop command: a server that survives SIGTERM and SIGKILL keeps its state, though signal 0 answers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-stop-kill-'));
    const server = startFakeServer();
    try {
      writeState(dir, server.pid);
      answerSignalsTo(server.pid, () => true);
      const out = captureOutput();

      expect(await commandStop(dir)).toBe(1);
      expect(out.stderr).toContain(`pid=${server.pid} is still running after the stop`);
      expect(out.stdout).not.toContain('stopped');
      expect(STATE_FILES.every((name) => existsSync(join(dir, name)))).toBe(true);
    } finally {
      server.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('start: a server of another target that cannot be stopped keeps its state, and no new server starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-start-'));
    const server = startFakeServer();
    try {
      writeState(dir, server.pid);
      answerSignalsTo(server.pid, () => { throw errorWithCode('EPERM'); });
      const out = captureOutput();
      const opts = {
        stateDir: dir,
        upstream: { target: 'https://b.example' },
        keySources: { env: 'PROXY_STOP_TEST_KEY' },
        patternSources: [],
        hostCheck: true,
        clientToken: 'none',
      };

      spawnGuard.refuse = true;
      try {
        expect(await commandStart(opts, { PROXY_STOP_TEST_KEY: 'test-key' })).toBe(1);
      } finally {
        spawnGuard.refuse = false;
      }
      expect(out.stderr).toContain(`pid=${server.pid} runs another target and could not be stopped`);
      expect(STATE_FILES.every((name) => existsSync(join(dir, name)))).toBe(true);
    } finally {
      server.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('start: a server with other request values that cannot be stopped keeps its state, fails with a message, and no new server starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-start-values-'));
    const port = await freePort();
    const server = startHealthServer(port);
    try {
      await new Promise((done) => server.stdout.once('data', done));
      writeState(dir, server.pid, port);
      answerSignalsTo(server.pid, () => { throw errorWithCode('EPERM'); });
      const out = captureOutput();
      const opts = {
        stateDir: dir,
        upstream: { target: OWN_TARGET },
        keySources: { env: 'PROXY_STOP_TEST_KEY' },
        patternSources: [],
        hostCheck: true,
        clientToken: 'none',
      };

      spawnGuard.refuse = true;
      try {
        expect(await commandStart(opts, { PROXY_STOP_TEST_KEY: 'test-key' })).toBe(1);
      } finally {
        spawnGuard.refuse = false;
      }
      expect(out.stderr).toContain(`pid=${server.pid} runs other request values and could not be stopped`);
      expect(out.stdout).not.toContain('already running');
      expect(out.stdout).not.toContain('started');
      expect(STATE_FILES.every((name) => existsSync(join(dir, name)))).toBe(true);
    } finally {
      server.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
