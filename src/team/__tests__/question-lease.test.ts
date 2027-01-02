import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const environmentIsolation = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { join: pathJoin }, { tmpdir: osTmpdir }] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:os'),
  ]);
  const previous = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    stateDir: process.env.OMC_STATE_DIR,
  };
  const root = mkdtempSync(pathJoin(osTmpdir(), 'omc-question-lease-import-'));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_STATE_DIR = pathJoin(root, 'state');
  return { previous, root };
});

import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  teamClaimTask,
  teamCreateTask,
  teamExtendClaimForQuestion,
  teamRenewTaskClaim,
  teamTransitionTaskStatus,
  withTaskClaimLock,
} from '../team-ops.js';
import type { TeamTask } from '../types.js';

const teamName = 'question-lease-team';
const start = Date.parse('2026-09-10T00:00:00.000Z');
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

afterAll(() => {
  restoreEnv('HOME', environmentIsolation.previous.home);
  restoreEnv('USERPROFILE', environmentIsolation.previous.userProfile);
  restoreEnv('OMC_STATE_DIR', environmentIsolation.previous.stateDir);
});

function teamRoot(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'team', teamName);
}

function taskPath(cwd: string, taskId: string): string {
  return join(teamRoot(cwd), 'tasks', `task-${taskId}.json`);
}

function task(id: string, status: TeamTask['status'], overrides: Partial<TeamTask> = {}): TeamTask {
  return {
    id,
    subject: `Task ${id}`,
    description: `Description for ${id}`,
    status,
    created_at: new Date(start).toISOString(),
    version: 1,
    ...overrides,
  };
}

async function writeTask(cwd: string, value: TeamTask): Promise<void> {
  const tasksDir = join(teamRoot(cwd), 'tasks');
  await mkdir(tasksDir, { recursive: true });
  await writeFile(taskPath(cwd, value.id), JSON.stringify(value, null, 2), 'utf8');
}

async function writeTeamConfig(cwd: string, activeRecovery?: { request_id: string; recovery_id: string; worker_name: string }): Promise<void> {
  await mkdir(teamRoot(cwd), { recursive: true });
  await writeFile(join(teamRoot(cwd), 'config.json'), JSON.stringify({
    name: teamName,
    task: 'question lease',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 2,
    max_workers: 20,
    workers: [
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
      { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
    ],
    created_at: new Date(start).toISOString(),
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    lifecycle_state: 'active',
    ...(activeRecovery ? { active_recovery: activeRecovery } : {}),
  }, null, 2), 'utf8');
}

async function readTaskOnDisk(cwd: string, taskId: string): Promise<TeamTask> {
  return JSON.parse(await readFile(taskPath(cwd, taskId), 'utf8')) as TeamTask;
}

describe('question lease', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-question-lease-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(cwd, { recursive: true, force: true });
  });

  it('keeps a claim alive for 8 hours after its worker asks a question', async () => {
    await writeTeamConfig(cwd);
    await teamCreateTask(teamName, { subject: 'Long task', description: 'waits for the leader', status: 'pending' }, cwd);
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);

    await teamExtendClaimForQuestion(teamName, 'worker-1', cwd);

    vi.setSystemTime(start + 8 * HOUR_MS);
    const completed = await teamTransitionTaskStatus(teamName, 'task-1', 'in_progress', 'completed', claimed.claimToken, cwd);
    expect(completed).toEqual({ ok: true, task: expect.objectContaining({ status: 'completed' }) });
  });

  it('keeps a recovery-adopted claim alive for 8 hours after its worker asks a question', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-2',
      claim: { owner: 'worker-2', token: 'token-2', leased_until: new Date(start + 15 * MINUTE_MS).toISOString() },
      recovery_adoption: {
        recovery_id: 'rec-1',
        request_id: 'req-1',
        continuation_sequence: 4,
        checkpoint_path: '/tmp/checkpoint.json',
        checkpoint_hash: 'hash',
        replacement_worker: 'worker-2',
        replacement_generation: 2,
        adopted_at: new Date(start).toISOString(),
      },
    }));

    await teamExtendClaimForQuestion(teamName, 'worker-2', cwd);

    vi.setSystemTime(start + 8 * HOUR_MS);
    const completed = await teamTransitionTaskStatus(teamName, 'task-1', 'in_progress', 'completed', 'token-2', cwd);
    expect(completed).toEqual({ ok: true, task: expect.objectContaining({ status: 'completed' }) });
  });

  it('keeps the question lease when a routine renewal follows an hour later', async () => {
    await writeTeamConfig(cwd);
    await teamCreateTask(teamName, { subject: 'Long task', description: 'waits for the leader', status: 'pending' }, cwd);
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    await teamExtendClaimForQuestion(teamName, 'worker-1', cwd);

    vi.setSystemTime(start + HOUR_MS);
    const renewed = await teamRenewTaskClaim(teamName, 'task-1', claimed.claimToken, 'worker-1', cwd);
    expect(renewed.ok).toBe(true);

    const onDisk = await readTaskOnDisk(cwd, '1');
    expect(Date.parse(onDisk.claim!.leased_until)).toBeGreaterThanOrEqual(start + 24 * HOUR_MS);
  });

  it('leaves a task held by another worker unchanged', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-2',
      claim: { owner: 'worker-2', token: 'token-2', leased_until: new Date(start + 15 * MINUTE_MS).toISOString() },
    }));
    const before = await readFile(taskPath(cwd, '1'), 'utf8');

    await teamExtendClaimForQuestion(teamName, 'worker-1', cwd);

    expect(await readFile(taskPath(cwd, '1'), 'utf8')).toBe(before);
  });

  /** Holds the task claim lock until the returned function is called. */
  async function holdTaskLock(): Promise<() => Promise<void>> {
    let acquired!: () => void;
    const heldSignal = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = withTaskClaimLock(teamName, '1', cwd, async () => {
      acquired();
      await gate;
    });
    await heldSignal;
    return async () => {
      release();
      await holder;
    };
  }

  it('retries a busy task lock briefly and still gives the claim the question lease', async () => {
    // Real timers: the retry waits on the clock, which the fake Date above would freeze.
    vi.useRealTimers();
    await writeTeamConfig(cwd);
    await teamCreateTask(teamName, { subject: 'Long task', description: 'waits for the leader', status: 'pending' }, cwd);
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    const releaseLock = await holdTaskLock();

    const before = Date.now();
    const extending = teamExtendClaimForQuestion(teamName, 'worker-1', cwd);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await releaseLock();
    await extending;

    const onDisk = await readTaskOnDisk(cwd, '1');
    expect(Date.parse(onDisk.claim!.leased_until)).toBeGreaterThanOrEqual(before + 24 * HOUR_MS);
  });

  it('logs the task and the code when a busy task lock stays busy, and does not throw', async () => {
    vi.useRealTimers();
    await writeTeamConfig(cwd);
    await teamCreateTask(teamName, { subject: 'Long task', description: 'waits for the leader', status: 'pending' }, cwd);
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const releaseLock = await holdTaskLock();

    try {
      await expect(teamExtendClaimForQuestion(teamName, 'worker-1', cwd)).resolves.toBeUndefined();
    } finally {
      await releaseLock();
      warn.mockRestore();
    }
    expect(warn).toHaveBeenCalledWith('[omc] team.team-ops extendClaimForQuestion task 1 refused: claim_conflict');
  });

  it('logs the task and the code when the claim lease has already expired', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-1',
      claim: { owner: 'worker-1', token: 'token-1', leased_until: new Date(start - MINUTE_MS).toISOString() },
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await teamExtendClaimForQuestion(teamName, 'worker-1', cwd);

    expect(warn).toHaveBeenCalledWith('[omc] team.team-ops extendClaimForQuestion task 1 refused: lease_expired');
    warn.mockRestore();
  });

  it('does not extend a claim while its worker is under active recovery', async () => {
    await writeTeamConfig(cwd, { request_id: 'req-1', recovery_id: 'rec-1', worker_name: 'worker-1' });
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-1',
      claim: { owner: 'worker-1', token: 'token-1', leased_until: new Date(start + 15 * MINUTE_MS).toISOString() },
    }));
    const before = await readFile(taskPath(cwd, '1'), 'utf8');

    await teamExtendClaimForQuestion(teamName, 'worker-1', cwd);

    expect(await readFile(taskPath(cwd, '1'), 'utf8')).toBe(before);
  });
});
