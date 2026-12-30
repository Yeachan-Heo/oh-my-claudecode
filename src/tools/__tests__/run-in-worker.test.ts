import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execFileSync, spawn } from 'child_process';
import { pathToFileURL } from 'url';
import { Worker } from 'worker_threads';
import type { WorkerOptions } from 'worker_threads';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runInChildProcess, runInWorker, toolWorkerScriptPath } from '../run-in-worker.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-run-in-worker-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Polls until `path` holds content, so a test can wait for the child process to start its task. A file that exists but
 * is still empty is the child between creating and writing it, so the poll does not stop there.
 */
async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 200 && !(existsSync(path) && readFileSync(path, 'utf8') !== ''); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** True when no process with this id exists any more. */
function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
beforeAll(() => {
  // The worker script bridge/tool-worker.cjs is not committed. It is rebuilt on every run: a bundle left by an earlier run
  // of the same CI workspace can predate this checkout's entry.
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs'], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
}, 60_000);

describe('toolWorkerScriptPath', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns the bundle named by OMC_TOOL_WORKER_SCRIPT', () => {
    const script = join(dir, 'named-worker.cjs');
    writeFileSync(script, '');
    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', script);
    expect(toolWorkerScriptPath()).toBe(script);
  });

  it('refuses a missing bundle named by OMC_TOOL_WORKER_SCRIPT instead of falling back to the bridge bundle', () => {
    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', join(dir, 'missing-worker.cjs'));
    expect(() => toolWorkerScriptPath()).toThrow(/not found/);
  });
});

describe('runInChildProcess', () => {
  it('returns the payload of the echo task', async () => {
    await expect(runInChildProcess('echo', { x: 1 }, 10_000)).resolves.toEqual({ x: 1 });
  }, 20_000);

  it('stops a task past its limit, and rejects only once the child process has exited', async () => {
    // The busy task spins for a minute and writes its pid first. The promise must settle only after that process is
    // gone: a rejection from the timer alone would leave the process alive while the call already returned.
    const pidFile = join(dir, 'busy.pid');
    const outcome = expect(runInChildProcess('busy', { ms: 60_000, pidFile }, 5_000)).rejects.toThrow(/timed out/);
    await waitForFile(pidFile);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await outcome;
    expect(isGone(pid)).toBe(true);
    await expect(runInChildProcess('echo', { ok: true }, 10_000)).resolves.toEqual({ ok: true });
  }, 40_000);

  it('kills its child when the parent process exits before the deadline', async () => {
    // The busy task writes its pid and then spins for a minute, so only the parent's exit handler can end it here: the
    // child's own watchdog has the same one-minute deadline.
    const pidFile = join(dir, 'parent-exit.pid');
    const moduleUrl = pathToFileURL(join(REPO_ROOT, 'src', 'tools', 'run-in-worker.ts')).href;
    const script = `
      import { existsSync, readFileSync } from 'node:fs';
      import { runInChildProcess } from ${JSON.stringify(moduleUrl)};
      void runInChildProcess('busy', { ms: 60_000, pidFile: ${JSON.stringify(pidFile)} }, 60_000);
      const timer = setInterval(() => {
        // A file that exists but is still empty is the child between creating and writing its pid: leaving then
        // would kill it before the pid is readable, and the test would read 0 instead of the child's id.
        if (existsSync(${JSON.stringify(pidFile)}) && readFileSync(${JSON.stringify(pidFile)}, 'utf8') !== '') {
          clearInterval(timer);
          process.exit(0);
        }
      }, 10);
    `;
    const parent = spawn(process.execPath, ['--import', TSX_LOADER, '--input-type=module', '--eval', script], {
      stdio: 'ignore',
    });
    // Registered before the wait: the parent exits as soon as it sees the pid file, so a listener added afterwards can
    // miss the event.
    const parentExited = new Promise<void>((resolve) => parent.once('exit', () => resolve()));
    await waitForFile(pidFile);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    await parentExited;
    for (let attempt = 0; attempt < 100 && !isGone(pid); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(isGone(pid)).toBe(true);
  }, 30_000);

  it('kills its child at the abort of its signal, and rejects at once when the signal is already aborted', async () => {
    const pidFile = join(dir, 'aborted.pid');
    const controller = new AbortController();
    const outcome = expect(runInChildProcess('busy', { ms: 60_000, pidFile }, 30_000, controller.signal)).rejects.toThrow(
      /was aborted/,
    );
    await waitForFile(pidFile);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    controller.abort();
    await outcome;
    expect(isGone(pid)).toBe(true);
    await expect(runInChildProcess('echo', {}, 10_000, controller.signal)).rejects.toThrow(/was aborted/);
  }, 40_000);

  it('rejects an unknown task', async () => {
    await expect(runInChildProcess('nosuchtask', {}, 10_000)).rejects.toThrow(/Unknown tool task/);
  }, 20_000);

  it('reports a child killed before its reply as a crash of the child', async () => {
    const script = join(dir, 'killed-child.cjs');
    writeFileSync(script, `process.kill(process.pid, 'SIGKILL');\n`);
    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', script);
    try {
      await expect(runInChildProcess('echo', {}, 10_000)).rejects.toThrow(
        'Tool task echo ended with code null (signal SIGKILL) before it returned a result',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it('reports an error that the child replies with as that error, not as a crash', async () => {
    const script = join(dir, 'replies-error-child.cjs');
    writeFileSync(
      script,
      `process.stdin.resume();\nprocess.stdin.on('end', () => process.stdout.write(JSON.stringify({ ok: false, error: 'bundle broken' })));\n`,
    );
    vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', script);
    try {
      await expect(runInChildProcess('echo', {}, 10_000)).rejects.toThrow('bundle broken');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it('reports a child that cannot start with its spawn error', async () => {
    const execPath = Object.getOwnPropertyDescriptor(process, 'execPath')!;
    Object.defineProperty(process, 'execPath', { ...execPath, value: join(dir, 'no-such-node') });
    try {
      await expect(runInChildProcess('echo', {}, 10_000)).rejects.toThrow('ENOENT');
    } finally {
      Object.defineProperty(process, 'execPath', execPath);
    }
  }, 20_000);

  it('ends a child at its own deadline, with no parent timer running, while its task is stuck', async () => {
    // Spawned directly, so no parent timer exists. The busy task blocks the child's main thread; only the child's own
    // watchdog can end it, by SIGKILL, at the deadline.
    const child = spawn(process.execPath, [toolWorkerScriptPath()], { stdio: ['pipe', 'pipe', 'ignore'] });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const started = Date.now();
    child.stdin.end(JSON.stringify({ task: 'busy', payload: { ms: 60_000 }, deadlineMs: 300 }));
    await exited;
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(child.signalCode).toBe('SIGKILL');
  }, 30_000);
});

describe('runInWorker', () => {
  it('terminates the worker thread when its signal aborts, and the thread has exited', async () => {
    // The busy task spins in the worker thread for 60 s. The rejection does not wait for that thread, so the test takes the
    // promise that terminate() returned: it settles only at the exit of the thread, which must come well before the 60 s.
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    try {
      const controller = new AbortController();
      const started = Date.now();
      const outcome = expect(runInWorker('busy', { ms: 60_000 }, 30_000, controller.signal)).rejects.toThrow('was aborted');
      setTimeout(() => controller.abort(), 100);
      await outcome;
      expect(terminate).toHaveBeenCalledTimes(1);
      await expect(terminate.mock.results[0].value).resolves.toBeTypeOf('number');
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      terminate.mockRestore();
    }
  }, 40_000);

  it('returns the payload of the echo task', async () => {
    await expect(runInWorker('echo', { x: 1 }, 1000)).resolves.toEqual({ x: 1 });
  });

  it('stops a task that runs past its limit and the next call still works', async () => {
    await expect(runInWorker('busy', { ms: 60_000 }, 200)).rejects.toThrow(/timed out/);
    await expect(runInWorker('echo', { ok: true }, 1000)).resolves.toEqual({ ok: true });
  }, 10_000);

  it('rejects an unknown task', async () => {
    await expect(runInWorker('nosuchtask', {}, 1000)).rejects.toThrow(/Unknown tool task/);
  });

  it('starts the worker with the 1024 MB old-generation heap limit', async () => {
    const started: Array<WorkerOptions | undefined> = [];
    vi.resetModules();
    vi.doMock('worker_threads', async (importOriginal) => {
      const actual = await importOriginal<typeof import('worker_threads')>();
      class RecordingWorker extends actual.Worker {
        constructor(filename: string | URL, options?: WorkerOptions) {
          started.push(options);
          super(filename, options);
        }
      }
      return { ...actual, Worker: RecordingWorker };
    });
    try {
      const recorded = await import('../run-in-worker.js');
      await expect(recorded.runInWorker('echo', { x: 1 }, 5000)).resolves.toEqual({ x: 1 });
    } finally {
      vi.doUnmock('worker_threads');
      vi.resetModules();
    }
    expect(started[0]).toMatchObject({ resourceLimits: { maxOldGenerationSizeMb: 1024 } });
  }, 20_000);

  it('does not run the sqlite task: a worker thread cannot be stopped inside native SQLite code', async () => {
    const operation = { op: 'list', path: join(REPO_ROOT, 'missing.db') };
    await expect(runInWorker('sqlite', { operation }, 1000)).rejects.toThrow(/Unknown tool task: sqlite/);
  });
});
