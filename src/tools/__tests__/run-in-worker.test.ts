import { existsSync } from 'fs';
import { join } from 'path';
import { execFileSync } from 'child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { runInWorker } from '../run-in-worker.js';

const REPO_ROOT = join(import.meta.dirname, '../../..');
// The worker script is bridge/tool-worker.cjs. It is not committed: the test builds it when it is missing.
const WORKER_SCRIPT = join(REPO_ROOT, 'bridge', 'tool-worker.cjs');

beforeAll(() => {
  if (existsSync(WORKER_SCRIPT)) return;
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs'], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
}, 60_000);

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

  it('does not run the sqlite task: a worker thread cannot be stopped inside native SQLite code', async () => {
    const operation = { op: 'list', path: join(REPO_ROOT, 'missing.db') };
    await expect(runInWorker('sqlite', { operation }, 1000)).rejects.toThrow(/Unknown tool task: sqlite/);
  });
});
