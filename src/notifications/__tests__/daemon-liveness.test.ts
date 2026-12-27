import { describe, expect, it } from 'vitest';
import { MAX_EXTENSIONS, probeLiveness, type LivenessDeps } from '../daemon-liveness.js';
import type { ProcessSample } from '../../features/proc-sample.js';

const INTERVAL_MS = 1000;

/** A daemon whose clock advances with each sleep; `pollStops` is the time after which the poll stops advancing. */
function fakeDaemon(options: { lastPollAt: number; cpuStep: number; pollResumesAt?: number; alive?: boolean }) {
  let now = 100_000;
  let lastPoll = options.lastPollAt;
  let cpu = 1000;
  const logs: string[] = [];
  const sample = (pid: number): ProcessSample | null => {
    if (options.alive === false) return null;
    cpu += options.cpuStep;
    return { pid, state: 'S', wchan: 'futex_wait_queue', cpuTicks: cpu, rssKb: 20480, sampledAt: now };
  };
  const deps: LivenessDeps = {
    readDaemon: () => ({ pid: 4242, lastPollAt: new Date(lastPoll).toISOString() }),
    sample,
    sleep: async (ms) => {
      now += ms;
      if (options.pollResumesAt !== undefined && now >= options.pollResumesAt) lastPoll = now;
    },
    now: () => now,
    log: (message) => logs.push(message),
  };
  return { deps, logs };
}

describe('probeLiveness', () => {
  it('is ok without waiting when the last poll is recent', async () => {
    const { deps } = fakeDaemon({ lastPollAt: 100_000 - INTERVAL_MS, cpuStep: 0 });
    await expect(probeLiveness(deps, INTERVAL_MS)).resolves.toEqual({ verdict: 'ok', extensions: 0 });
  });

  it('reports stalled with evidence when the poll is stale and the CPU time is flat', async () => {
    const { deps } = fakeDaemon({ lastPollAt: 100_000 - 10 * INTERVAL_MS, cpuStep: 0 });
    const result = await probeLiveness(deps, INTERVAL_MS);

    expect(result).toEqual({
      verdict: 'stalled',
      evidence: {
        pid: 4242,
        state: 'S',
        wchan: 'futex_wait_queue',
        cpuDelta: 0,
        rssKb: 20480,
        lastPollAgeMs: expect.any(Number),
      },
    });
  });

  it('reports busy after six extensions while the CPU time keeps growing, logging each one', async () => {
    const { deps, logs } = fakeDaemon({ lastPollAt: 100_000 - 10 * INTERVAL_MS, cpuStep: 40 });
    const result = await probeLiveness(deps, INTERVAL_MS);

    expect(result).toMatchObject({ verdict: 'busy', extensions: MAX_EXTENSIONS });
    expect(MAX_EXTENSIONS).toBe(6);
    expect(logs).toHaveLength(MAX_EXTENSIONS);
    expect(logs[0]).toContain('extension 1/6');
  });

  it('returns ok when the poll resumes during an extension', async () => {
    const { deps } = fakeDaemon({
      lastPollAt: 100_000 - 10 * INTERVAL_MS,
      cpuStep: 40,
      pollResumesAt: 100_000 + 2 * INTERVAL_MS,
    });
    await expect(probeLiveness(deps, INTERVAL_MS)).resolves.toEqual({ verdict: 'ok', extensions: 1 });
  });

  it('reports stopped when the process is gone', async () => {
    const { deps } = fakeDaemon({ lastPollAt: 100_000 - 10 * INTERVAL_MS, cpuStep: 0, alive: false });
    await expect(probeLiveness(deps, INTERVAL_MS)).resolves.toEqual({ verdict: 'stopped' });
  });

  it('keeps waiting through one flat interval, since a slow network request leaves the CPU flat', async () => {
    const { deps } = fakeDaemon({
      lastPollAt: 100_000 - 10 * INTERVAL_MS,
      cpuStep: 0,
      pollResumesAt: 100_000 + 2 * INTERVAL_MS,
    });
    await expect(probeLiveness(deps, INTERVAL_MS)).resolves.toEqual({ verdict: 'ok', extensions: 0 });
  });

  it('reports unavailable without judging the daemon when no process sampler exists', async () => {
    const { deps } = fakeDaemon({ lastPollAt: 100_000 - 10 * INTERVAL_MS, cpuStep: 0 });
    await expect(probeLiveness({ ...deps, available: () => false }, INTERVAL_MS)).resolves.toEqual({
      verdict: 'unavailable',
    });
  });
});
