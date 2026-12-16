import { describe, expect, it } from 'vitest';
import { runInWorker } from '../run-in-worker.js';

// The worker script is bridge/tool-worker.cjs, built by `npm run build:tool-worker`.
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
