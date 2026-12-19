import { join } from 'path';
import { execFileSync, spawn } from 'child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { runInChildProcess, runInWorker, toolWorkerScriptPath } from '../run-in-worker.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
beforeAll(() => {
  // The worker script bridge/tool-worker.cjs is not committed. It is rebuilt on every run: a bundle left by an earlier run
  // of the same CI workspace can predate this checkout's entry.
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs'], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
}, 60_000);

describe('runInChildProcess', () => {
  it('returns the payload of the echo task', async () => {
    await expect(runInChildProcess('echo', { x: 1 }, 10_000)).resolves.toEqual({ x: 1 });
  }, 20_000);

  it('stops a task past its limit, and rejects only once the child process has exited', async () => {
    // The busy task spins for a minute. The child is killed at the limit and the promise settles after its exit, so the
    // rejection comes at the limit; a child that were not killed would hold the promise until the spin ends.
    const started = Date.now();
    await expect(runInChildProcess('busy', { ms: 60_000 }, 500)).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(30_000);
    await expect(runInChildProcess('echo', { ok: true }, 10_000)).resolves.toEqual({ ok: true });
  }, 40_000);

  it('rejects an unknown task', async () => {
    await expect(runInChildProcess('nosuchtask', {}, 10_000)).rejects.toThrow(/Unknown tool task/);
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
});
