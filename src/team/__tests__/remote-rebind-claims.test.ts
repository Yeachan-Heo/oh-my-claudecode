import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const homeIsolation = await vi.hoisted(async () => {
  const { mkdtempSync: makeTemp, realpathSync: resolveReal } = await import('node:fs');
  const { join: pathJoin } = await import('node:path');
  const { tmpdir: osTmpdir } = await import('node:os');
  const previous = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
  };
  const root = resolveReal.native(makeTemp(pathJoin(osTmpdir(), 'omc-rebind-claims-home-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  return { previous, root };
});

import { absPath, TeamPaths } from '../state-paths.js';
import {
  teamClaimTask,
  teamCreateTask,
  teamRebindRemoteClaims,
  teamTransitionTaskStatus,
} from '../team-ops.js';
import type { TeamTaskV2 } from '../types.js';

const teamName = 'rebind-claims-team';
const timestamp = '2026-12-31T04:00:00.000Z';
const OLD_ATTEMPT = 'attempt-old-1';
const NEW_ATTEMPT = 'attempt-new-2';
const OTHER_ATTEMPT = 'attempt-older-0';
const ATTEMPT_ENV = 'OMC_WORKER_LAUNCH_ATTEMPT_ID';

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

afterAll(async () => {
  restoreEnv('HOME', homeIsolation.previous.home);
  restoreEnv('USERPROFILE', homeIsolation.previous.userProfile);
  await rm(homeIsolation.root, { recursive: true, force: true });
});

function taskPath(cwd: string, taskId: string): string {
  return join(absPath(cwd, TeamPaths.tasks(teamName)), `task-${taskId}.json`);
}

function workerFilePath(cwd: string, workerName: string, fileName: string): string {
  return join(absPath(cwd, TeamPaths.workerDir(teamName, workerName)), fileName);
}

async function readTask(cwd: string, taskId: string): Promise<TeamTaskV2> {
  return JSON.parse(await readFile(taskPath(cwd, taskId), 'utf8')) as TeamTaskV2;
}

async function writeTask(cwd: string, task: TeamTaskV2): Promise<void> {
  await writeFile(taskPath(cwd, task.id), JSON.stringify(task, null, 2), 'utf8');
}

async function writeWorkerRecord(cwd: string, workerName: string, fileName: string, value: unknown): Promise<string> {
  const path = workerFilePath(cwd, workerName, fileName);
  const text = JSON.stringify(value, null, 2);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, 'utf8');
  return text;
}

async function readWorkerText(cwd: string, workerName: string, fileName: string): Promise<string> {
  return readFile(workerFilePath(cwd, workerName, fileName), 'utf8');
}

async function readWorkerRecord(cwd: string, workerName: string, fileName: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readWorkerText(cwd, workerName, fileName)) as Record<string, unknown>;
}

function providerSession(attemptId: string): Record<string, unknown> {
  return {
    schema_version: 1,
    provider: 'claude',
    session_id: 'session-1',
    transcript_path: null,
    cwd: '/work',
    launch_attempt_id: attemptId,
    host_pid: null,
    source: 'hook',
    recorded_at: timestamp,
  };
}

function providerState(attemptId: string): Record<string, unknown> {
  return {
    schema_version: 1,
    provider: 'claude',
    source: 'hook',
    launch_attempt_id: attemptId,
    state: 'idle',
    updated_at: timestamp,
  };
}

function providerFailure(attemptId: string): Record<string, unknown> {
  return {
    schema_version: 1,
    error: 'rate_limit',
    at: timestamp,
    launch_attempt_id: attemptId,
  };
}

async function writeTeamConfig(cwd: string): Promise<void> {
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({
    name: teamName,
    task: 'rebind remote claims',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 2,
    max_workers: 20,
    workers: [
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
      { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
    ],
    created_at: timestamp,
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    lifecycle_state: 'active',
  }, null, 2), 'utf8');
}

/** Creates a task and claims it as the worker, with the launch attempt the claim records. */
async function claimTask(cwd: string, workerName: string, attemptId: string): Promise<{ id: string; token: string }> {
  const created = await teamCreateTask(teamName, {
    subject: `Task for ${workerName}`,
    description: 'remote rebind fixture',
    status: 'pending',
  }, cwd);
  process.env[ATTEMPT_ENV] = attemptId;
  try {
    const claimed = await teamClaimTask(teamName, created.id, workerName, null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    return { id: created.id, token: claimed.claimToken };
  } finally {
    delete process.env[ATTEMPT_ENV];
  }
}

describe('teamRebindRemoteClaims', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-rebind-claims-')));
    await writeTeamConfig(cwd);
  });

  afterEach(async () => {
    delete process.env[ATTEMPT_ENV];
    await rm(cwd, { recursive: true, force: true });
  });

  it('moves an open claim to the new attempt and keeps its token, lease and version', async () => {
    const claimed = await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    const before = await readTask(cwd, claimed.id);

    const result = await teamRebindRemoteClaims(teamName, 'worker-1', NEW_ATTEMPT, cwd, OLD_ATTEMPT);
    const after = await readTask(cwd, claimed.id);

    expect(result.tasks).toEqual([claimed.id]);
    expect(after.claim).toEqual({ ...before.claim, launch_attempt_id: NEW_ATTEMPT });
    expect(after.claim?.token).toBe(claimed.token);
    expect(after.claim?.leased_until).toBe(before.claim?.leased_until);
    expect(after.version).toBe(before.version);
    expect(after.status).toBe('in_progress');
    expect(after.owner).toBe('worker-1');
  });

  it('leaves the open claims of other workers and the finished tasks as they are', async () => {
    const own = await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    const otherWorker = await claimTask(cwd, 'worker-2', OLD_ATTEMPT);
    const finished = await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    const done = await teamTransitionTaskStatus(teamName, finished.id, 'in_progress', 'completed', finished.token, cwd, {
      result: 'done before the reattach',
    });
    if (!done.ok) throw new Error(`transition failed: ${done.error}`);
    const otherWorkerBefore = await readFile(taskPath(cwd, otherWorker.id), 'utf8');
    const finishedBefore = await readFile(taskPath(cwd, finished.id), 'utf8');

    const result = await teamRebindRemoteClaims(teamName, 'worker-1', NEW_ATTEMPT, cwd, OLD_ATTEMPT);

    expect(result.tasks).toEqual([own.id]);
    expect(await readFile(taskPath(cwd, otherWorker.id), 'utf8')).toBe(otherWorkerBefore);
    expect(await readFile(taskPath(cwd, finished.id), 'utf8')).toBe(finishedBefore);
    expect((await readTask(cwd, finished.id)).last_claim_launch_attempt_id).toBe(OLD_ATTEMPT);
  });

  it('changes nothing when it runs a second time', async () => {
    const claimed = await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    await writeWorkerRecord(cwd, 'worker-1', 'provider-session.json', providerSession(OLD_ATTEMPT));
    await teamRebindRemoteClaims(teamName, 'worker-1', NEW_ATTEMPT, cwd, OLD_ATTEMPT);
    const taskAfterFirst = await readFile(taskPath(cwd, claimed.id), 'utf8');
    const sessionAfterFirst = await readWorkerText(cwd, 'worker-1', 'provider-session.json');

    const second = await teamRebindRemoteClaims(teamName, 'worker-1', NEW_ATTEMPT, cwd, OLD_ATTEMPT);

    expect(second).toEqual({ tasks: [], files: [] });
    expect(await readFile(taskPath(cwd, claimed.id), 'utf8')).toBe(taskAfterFirst);
    expect(await readWorkerText(cwd, 'worker-1', 'provider-session.json')).toBe(sessionAfterFirst);
  });

  it('lets a completion with the token from before the reattach through and records the new attempt', async () => {
    const claimed = await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    await teamRebindRemoteClaims(teamName, 'worker-1', NEW_ATTEMPT, cwd, OLD_ATTEMPT);

    const done = await teamTransitionTaskStatus(teamName, claimed.id, 'in_progress', 'completed', claimed.token, cwd, {
      result: 'finished after the reattach',
    });

    if (!done.ok) throw new Error(`transition failed: ${done.error}`);
    expect(done.task.status).toBe('completed');
    expect(done.task.last_claim_launch_attempt_id).toBe(NEW_ATTEMPT);
  });

  it('rewrites the provider records of the previous attempt and leaves other attempts and workers alone', async () => {
    await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    await writeWorkerRecord(cwd, 'worker-1', 'provider-session.json', providerSession(OLD_ATTEMPT));
    await writeWorkerRecord(cwd, 'worker-1', 'provider-state.json', providerState(OLD_ATTEMPT));
    const failureText = await writeWorkerRecord(cwd, 'worker-1', 'provider-failure.json', providerFailure(OTHER_ATTEMPT));
    const otherWorkerText = await writeWorkerRecord(cwd, 'worker-2', 'provider-session.json', providerSession(OLD_ATTEMPT));

    const result = await teamRebindRemoteClaims(teamName, 'worker-1', NEW_ATTEMPT, cwd, OLD_ATTEMPT);

    expect(result.files).toEqual(['provider-session.json', 'provider-state.json']);
    expect(await readWorkerRecord(cwd, 'worker-1', 'provider-session.json')).toEqual({
      ...providerSession(OLD_ATTEMPT),
      launch_attempt_id: NEW_ATTEMPT,
    });
    expect(await readWorkerRecord(cwd, 'worker-1', 'provider-state.json')).toEqual({
      ...providerState(OLD_ATTEMPT),
      launch_attempt_id: NEW_ATTEMPT,
    });
    expect(await readWorkerText(cwd, 'worker-1', 'provider-failure.json')).toBe(failureText);
    expect(await readWorkerText(cwd, 'worker-2', 'provider-session.json')).toBe(otherWorkerText);
  });

  it('finishes an interrupted call: a run again moves the claims that are still open', async () => {
    const first = await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    const second = await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    await writeWorkerRecord(cwd, 'worker-1', 'provider-session.json', providerSession(NEW_ATTEMPT));
    const moved = await readTask(cwd, first.id);
    await writeTask(cwd, { ...moved, claim: { ...moved.claim!, launch_attempt_id: NEW_ATTEMPT } });

    const result = await teamRebindRemoteClaims(teamName, 'worker-1', NEW_ATTEMPT, cwd, OLD_ATTEMPT);

    expect(result).toEqual({ tasks: [second.id], files: [] });
    expect((await readTask(cwd, second.id)).claim).toMatchObject({ token: expect.any(String), launch_attempt_id: NEW_ATTEMPT });
    // The first claim already names the new attempt, so the rerun leaves it as the interrupted call wrote it.
    expect((await readTask(cwd, first.id)).claim).toEqual({ ...moved.claim, launch_attempt_id: NEW_ATTEMPT });
  });

  it('rejects an empty launch attempt id before it touches any claim', async () => {
    const claimed = await claimTask(cwd, 'worker-1', OLD_ATTEMPT);
    const before = await readFile(taskPath(cwd, claimed.id), 'utf8');

    await expect(teamRebindRemoteClaims(teamName, 'worker-1', '  ', cwd, OLD_ATTEMPT)).rejects.toThrow('invalid_launch_attempt_id');
    expect(await readFile(taskPath(cwd, claimed.id), 'utf8')).toBe(before);
  });
});
