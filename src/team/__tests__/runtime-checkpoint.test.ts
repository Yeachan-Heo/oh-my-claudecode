import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { ensureRuntimeCheckpoints } from '../runtime-checkpoint.js';
import {
  MAX_TASK_RECOVERY_CHECKPOINT_BYTES,
  hashTaskRecoveryCheckpointPayload,
  publishTaskRecoveryCheckpoint,
  selectTaskRecoveryCheckpoint,
  taskRecoveryClaimTokenHash,
} from '../task-recovery-checkpoint.js';
import { TeamPaths, absPath } from '../state-paths.js';
import type { TeamTaskV2 } from '../types.js';

const publishFailure = vi.hoisted(() => ({ taskId: null as string | null }));
vi.mock('../team-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../team-ops.js')>();
  return {
    ...actual,
    teamPublishTaskRecoveryCheckpoint: async (input: Parameters<typeof actual.teamPublishTaskRecoveryCheckpoint>[0], cwd: string) => {
      if (input.taskId === publishFailure.taskId) throw new Error('simulated publish failure');
      return actual.teamPublishTaskRecoveryCheckpoint(input, cwd);
    },
  };
});

const teamName = 'runtime-checkpoint-team';
const workerName = 'worker-1';
const claimToken = 'claim-token';
let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;

function task(overrides: Partial<TeamTaskV2> = {}): TeamTaskV2 {
  return {
    id: '1', subject: 'Recover', description: 'Recover safely', status: 'in_progress',
    owner: workerName, version: 3, created_at: '2026-01-01T00:00:00.000Z',
    claim: { owner: workerName, token: claimToken, leased_until: '2099-01-01T00:00:00.000Z' },
    ...overrides,
  } as TeamTaskV2;
}

function writeTask(value: TeamTaskV2): void {
  const path = absPath(cwd, TeamPaths.taskFile(teamName, value.id));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function checkpointDir(taskId = '1', token = claimToken): string {
  return absPath(cwd, TeamPaths.checkpoints(teamName, taskId, taskRecoveryClaimTokenHash(token)));
}

function checkpointPath(sequence: number, taskId = '1', token = claimToken): string {
  return absPath(cwd, TeamPaths.checkpoint(teamName, taskId, taskRecoveryClaimTokenHash(token), sequence));
}

async function publishAt(value: TeamTaskV2, sequence: number, resumePayload: unknown) {
  return publishTaskRecoveryCheckpoint({
    teamName, taskId: value.id, workerName, taskVersion: value.version, claimToken: value.claim!.token, sequence, resumePayload,
  }, cwd, {
    readTask: async () => value,
    withTaskLock: async <T>(_team: string, _task: string, _cwd: string, fn: () => Promise<T>) => ({ ok: true as const, value: await fn() }),
  });
}

function readPayload(path: string): { previous_payload: unknown; reason: string; note: string; last_status: unknown } {
  return (JSON.parse(readFileSync(path, 'utf8')) as { resume_payload: { previous_payload: unknown; reason: string; note: string; last_status: unknown } }).resume_payload;
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'omc-runtime-checkpoint-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
});
afterEach(() => {
  publishFailure.taskId = null;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
  rmSync(cwd, { recursive: true, force: true });
});

describe('ensureRuntimeCheckpoints', () => {
  it('publishes sequence 1 for an in-progress task without a checkpoint, and the selector then accepts it', async () => {
    writeTask(task());
    const results = await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped');
    expect(results).toEqual([{
      taskId: '1', ok: true, action: 'published', sequence: 1, path: checkpointPath(1), previousPayloadIncluded: false,
    }]);
    expect(readPayload(checkpointPath(1))).toEqual({
      source: 'omc-runtime', reason: 'worker_stopped', note: expect.any(String), last_status: {}, previous_payload: null,
    });
    expect(await selectTaskRecoveryCheckpoint(teamName, task(), cwd)).toMatchObject({ ok: true, checkpoint: { sequence: 1 } });
  });

  it('records the usage_limit reason in the published payload', async () => {
    writeTask(task());
    await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'usage_limit');
    expect(readPayload(checkpointPath(1)).reason).toBe('usage_limit');
  });

  it('publishes after a stale checkpoint and carries the newest valid payload as previous_payload', async () => {
    expect(await publishAt(task({ version: 2 }), 1, { cursor: 4 })).toMatchObject({ ok: true });
    writeTask(task());
    const results = await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped');
    expect(results).toEqual([{
      taskId: '1', ok: true, action: 'published', sequence: 2, path: checkpointPath(2), previousPayloadIncluded: true,
    }]);
    expect(readPayload(checkpointPath(2)).previous_payload).toEqual({ cursor: 4 });
  });

  it('stores previous_payload as null when the nested publication would exceed the checkpoint size limit', async () => {
    const largePayload = { blob: 'x'.repeat(MAX_TASK_RECOVERY_CHECKPOINT_BYTES - 64) };
    expect(await publishAt(task({ version: 2 }), 1, largePayload)).toMatchObject({ ok: true });
    writeTask(task());
    const results = await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'usage_limit');
    expect(results).toEqual([{
      taskId: '1', ok: true, action: 'published', sequence: 2, path: checkpointPath(2), previousPayloadIncluded: false,
    }]);
    expect(readPayload(checkpointPath(2))).toMatchObject({ reason: 'usage_limit', previous_payload: null, previous_payload_omitted: true });
    expect(await selectTaskRecoveryCheckpoint(teamName, task(), cwd)).toMatchObject({ ok: true, checkpoint: { sequence: 2 } });
  });

  it('reports a malformed checkpoint as an error and writes nothing', async () => {
    writeTask(task());
    mkdirSync(checkpointDir(), { recursive: true });
    writeFileSync(join(checkpointDir(), '1.json'), '{not json');
    const results = await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped');
    expect(results).toEqual([{ taskId: '1', ok: false, error: 'malformed' }]);
    expect(readdirSync(checkpointDir())).toEqual(['1.json']);
  });

  it('reports an ambiguous checkpoint set as an error and writes nothing', async () => {
    writeTask(task());
    expect(await publishAt(task(), 1, { a: 1 })).toMatchObject({ ok: true });
    const original = JSON.parse(readFileSync(checkpointPath(1), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(checkpointDir(), '01.json'), JSON.stringify({
      ...original, resume_payload: { a: 2 }, resume_payload_hash: hashTaskRecoveryCheckpointPayload({ a: 2 }),
    }));
    // latest.json is written beside the checkpoints by the first publication; the selector ignores it.
    const before = readdirSync(checkpointDir()).sort();
    expect(before).toEqual(['01.json', '1.json', 'latest.json']);
    const results = await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped');
    expect(results).toEqual([{ taskId: '1', ok: false, error: 'ambiguous' }]);
    expect(readdirSync(checkpointDir()).sort()).toEqual(before);
  });

  it('reports an exception for one task and still publishes the other tasks', async () => {
    writeTask(task());
    writeTask(task({ id: '2' }));
    publishFailure.taskId = '1';
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const results = await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped');
      expect(results).toHaveLength(2);
      expect(results).toEqual(expect.arrayContaining([
        { taskId: '1', ok: false, error: 'unexpected_error' },
        { taskId: '2', ok: true, action: 'published', sequence: 1, path: checkpointPath(1, '2'), previousPayloadIncluded: false },
      ]));
      expect(readPayload(checkpointPath(1, '2')).reason).toBe('worker_stopped');
      const output = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(output).toContain('task 1');
      expect(output).toContain('simulated publish failure');
    } finally {
      stderr.mockRestore();
    }
  });

  it('leaves a task owned by another worker untouched', async () => {
    writeTask(task({ id: '2', owner: 'worker-2', claim: { owner: 'worker-2', token: 'other-token', leased_until: '2099-01-01T00:00:00.000Z' } }));
    expect(await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped')).toEqual([]);
    expect(existsSync(checkpointDir('2', 'other-token'))).toBe(false);
  });

  it('skips tasks of this worker that are not in progress', async () => {
    writeTask(task({ id: '3', status: 'pending', claim: undefined }));
    writeTask(task({ id: '4', status: 'completed', claim: undefined }));
    expect(await ensureRuntimeCheckpoints(teamName, workerName, cwd, 'worker_stopped')).toEqual([]);
    expect(existsSync(checkpointDir('3'))).toBe(false);
    expect(existsSync(checkpointDir('4'))).toBe(false);
  });
});
