import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transitionTaskStatus } from '../state/tasks.js';

type TransitionDeps = Parameters<typeof transitionTaskStatus>[5];

describe('transitionTaskStatus track-record hook', () => {
  it('reports a completed transition to recordOutcome with the owner and elapsed time', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-transition-track-'));
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    const task = {
      id: '1',
      subject: 'Implement parser',
      description: 'Write the parser.',
      status: 'in_progress',
      owner: 'worker-1',
      claim: { owner: 'worker-1', token: 'token-1', leased_until: new Date(Date.now() + 60_000).toISOString() },
      version: 1,
      created_at: createdAt,
    };
    const recordOutcome = vi.fn(async (_outcome: { owner: string; outcome: string; durationMs: number }) => {});
    const deps = {
      teamName: 'track-team',
      cwd,
      readTask: async () => task,
      readTeamConfig: async () => ({ workers: [{ name: 'worker-1' }] }),
      withTaskClaimLock: async <T>(_team: string, _taskId: string, _cwd: string, fn: () => Promise<T>) => ({
        ok: true as const,
        value: await fn(),
      }),
      normalizeTask: (value: unknown) => value,
      isTerminalTaskStatus: (status: string) => status === 'completed' || status === 'failed',
      canTransitionTaskStatus: () => true,
      taskFilePath: () => join(cwd, 'task-1.json'),
      writeAtomic: async () => {},
      appendTeamEvent: async () => {},
      markTaskCompleted: async () => {},
      recordOutcome,
    } as unknown as TransitionDeps;

    const result = await transitionTaskStatus('1', 'in_progress', 'completed', 'token-1', undefined, deps);

    expect(result.ok).toBe(true);
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    expect(recordOutcome).toHaveBeenCalledWith({
      owner: 'worker-1',
      outcome: 'completed',
      durationMs: expect.any(Number),
    });
    expect(recordOutcome.mock.calls[0]?.[0].durationMs).toBeGreaterThanOrEqual(60_000);
  });

  it('calls recordOutcome after the task claim lock is released', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-transition-lock-'));
    let lockHeld = false;
    let calledWhileLocked: boolean | undefined;
    const recordOutcome = vi.fn(async () => {
      calledWhileLocked = lockHeld;
    });
    const deps = completedTransitionDeps(cwd, new Date(Date.now() - 1_000).toISOString(), recordOutcome, {
      withTaskClaimLock: async <T>(_team: string, _taskId: string, _cwd: string, fn: () => Promise<T>) => {
        lockHeld = true;
        try {
          return { ok: true as const, value: await fn() };
        } finally {
          lockHeld = false;
        }
      },
    });

    const result = await transitionTaskStatus('1', 'in_progress', 'completed', 'token-1', undefined, deps);

    expect(result.ok).toBe(true);
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    expect(calledWhileLocked).toBe(false);
  });

  it('reports a zero duration when created_at is malformed', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-transition-nan-'));
    const recordOutcome = vi.fn(async (_outcome: { owner: string; outcome: string; durationMs: number }) => {});
    const deps = completedTransitionDeps(cwd, 'not-a-date', recordOutcome);

    const result = await transitionTaskStatus('1', 'in_progress', 'completed', 'token-1', undefined, deps);

    expect(result.ok).toBe(true);
    expect(recordOutcome).toHaveBeenCalledWith({ owner: 'worker-1', outcome: 'completed', durationMs: 0 });
  });
});

function completedTransitionDeps(
  cwd: string,
  createdAt: string,
  recordOutcome: (outcome: { owner: string; outcome: string; durationMs: number }) => Promise<void>,
  overrides: Partial<Record<'withTaskClaimLock', unknown>> = {},
): TransitionDeps {
  const task = {
    id: '1',
    subject: 'Implement parser',
    description: 'Write the parser.',
    status: 'in_progress',
    owner: 'worker-1',
    claim: { owner: 'worker-1', token: 'token-1', leased_until: new Date(Date.now() + 60_000).toISOString() },
    version: 1,
    created_at: createdAt,
  };
  return {
    teamName: 'track-team',
    cwd,
    readTask: async () => task,
    readTeamConfig: async () => ({ workers: [{ name: 'worker-1' }] }),
    withTaskClaimLock: async <T>(_team: string, _taskId: string, _cwd: string, fn: () => Promise<T>) => ({
      ok: true as const,
      value: await fn(),
    }),
    normalizeTask: (value: unknown) => value,
    isTerminalTaskStatus: (status: string) => status === 'completed' || status === 'failed',
    canTransitionTaskStatus: () => true,
    taskFilePath: () => join(cwd, 'task-1.json'),
    writeAtomic: async () => {},
    appendTeamEvent: async () => {},
    markTaskCompleted: async () => {},
    recordOutcome,
    ...overrides,
  } as unknown as TransitionDeps;
}
