import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { clearWorktreeCache, getOmcRoot } from '../../lib/worktree-paths.js';
import {
  teamClaimTask,
  teamCreateTask,
  teamListMailbox,
  teamReadCanonicalMailboxMessageStrict,
  teamReadTaskApproval,
  teamSendMessage,
  teamWriteTaskApproval,
} from '../team-ops.js';
import { claimTask } from '../state/tasks.js';
import type { TeamTaskV2 } from '../types.js';

// Wraps the real claimTask so a test can change the task file inside the claim lock.
vi.mock('../state/tasks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/tasks.js')>();
  return { ...actual, claimTask: vi.fn(actual.claimTask) };
});

describe('team-ops review defects', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;
  const teamName = 'defect-team';

  function teamRoot(): string {
    return join(getOmcRoot(tempDir), 'state', 'team', teamName);
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'team-ops-defects-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    delete process.env.OMC_STATE_DIR;
    clearWorktreeCache();
    mkdirSync(join(teamRoot(), 'tasks'), { recursive: true });
    writeFileSync(join(teamRoot(), 'config.json'), JSON.stringify({
      name: teamName,
      task: 'test',
      agent_type: 'executor',
      worker_count: 1,
      max_workers: 20,
      tmux_session: 'test-session',
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
      created_at: new Date().toISOString(),
      next_task_id: 1,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
    }));
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('claimTask re-checks the plan-approval gate under the claim lock', async () => {
    // The task reads as not needing a code change until the claim lock is entered.
    // A concurrent update sets the flag at that point, so only the locked read sees it.
    let locked = false;
    const task = (requiresCodeChange: boolean): TeamTaskV2 => ({
      id: '1',
      subject: 'Gated',
      description: 'd',
      status: 'pending',
      version: 1,
      requires_code_change: requiresCodeChange,
    } as TeamTaskV2);
    const result = await claimTask('1', 'worker-1', null, {
      teamName,
      cwd: tempDir,
      readTeamConfig: async () => ({ workers: [{ name: 'worker-1' }] }),
      readTask: async () => task(locked),
      claimGate: async (current) => !current.requires_code_change,
      withTaskClaimLock: async (_team, _id, _cwd, fn) => {
        locked = true;
        return { ok: true as const, value: await fn() };
      },
      normalizeTask: (value) => value as TeamTaskV2,
      isTerminalTaskStatus: () => false,
      taskFilePath: (_team, id) => join(tempDir, `${id}.json`),
      writeAtomic: async () => undefined,
    });
    expect(result).toEqual({ ok: false, error: 'blocked_dependency', dependencies: ['approval-required'] });
  });

  it('teamClaimTask refuses a claim when requires_code_change is set inside the claim lock', async () => {
    const configPath = join(teamRoot(), 'config.json');
    writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(readFileSync(configPath, 'utf8')),
      governance: {
        delegation_only: false,
        plan_approval_required: true,
        nested_teams_allowed: false,
        one_team_per_leader_session: true,
        cleanup_requires_all_workers_inactive: true,
      },
    }));
    const created = await teamCreateTask(
      teamName,
      { subject: 'Gated', description: 'd', status: 'pending', requires_code_change: false },
      tempDir,
    );
    const taskPath = join(teamRoot(), 'tasks', `task-${created.id}.json`);

    const actual = await vi.importActual<typeof import('../state/tasks.js')>('../state/tasks.js');
    vi.mocked(claimTask).mockImplementationOnce((id, worker, version, deps) => actual.claimTask(id, worker, version, {
      ...deps,
      withTaskClaimLock: <T>(team: string, taskId: string, cwd: string, fn: () => Promise<T>) =>
        deps.withTaskClaimLock(team, taskId, cwd, async () => {
          const current = JSON.parse(readFileSync(taskPath, 'utf8')) as Record<string, unknown>;
          writeFileSync(taskPath, JSON.stringify({ ...current, requires_code_change: true }));
          return fn();
        }),
    }));

    const result = await teamClaimTask(teamName, created.id, 'worker-1', null, tempDir);
    expect(result).toEqual({ ok: false, error: 'blocked_dependency', dependencies: ['approval-required'] });
    expect(JSON.parse(readFileSync(taskPath, 'utf8')).status).toBe('pending');
  });

  it('approval records use the normalized task id and cannot escape the approvals directory', async () => {
    const configPath = join(teamRoot(), 'config.json');
    const configBefore = readFileSync(configPath, 'utf8');
    const record = {
      task_id: '../config',
      required: true,
      status: 'approved' as const,
      reviewer: 'leader',
      decision_reason: 'ok',
      decided_at: '2026-12-20T00:00:00.000Z',
    };
    await expect(teamWriteTaskApproval(teamName, record, tempDir)).rejects.toThrow(/invalid_task_id/);
    expect(readFileSync(configPath, 'utf8')).toBe(configBefore);

    await teamWriteTaskApproval(teamName, { ...record, task_id: '1' }, tempDir);
    await expect(teamReadTaskApproval(teamName, 'task-1', tempDir)).resolves.toMatchObject({
      task_id: '1',
      status: 'approved',
    });
  });

  it('teamCreateTask skips a legacy {id}.json task file when choosing the next id', async () => {
    writeFileSync(join(teamRoot(), 'tasks', '1.json'), JSON.stringify({
      id: '1',
      subject: 'Legacy',
      description: 'd',
      status: 'pending',
      version: 1,
      created_at: '2026-01-01T00:00:00.000Z',
    }));
    const created = await teamCreateTask(teamName, { subject: 'New', description: 'd', status: 'pending' }, tempDir);
    expect(created.id).toBe('2');
    expect(readFileSync(join(teamRoot(), 'tasks', '1.json'), 'utf8')).toContain('Legacy');

    const child = await teamCreateTask(
      teamName,
      { subject: 'Child', description: 'd', status: 'pending', depends_on: ['1'] },
      tempDir,
    );
    expect(child.id).toBe('3');
  });

  it('a message body with edge whitespace stays readable by the strict mailbox reader', async () => {
    const first = await teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Please review the diff\n', tempDir);
    await expect(teamReadCanonicalMailboxMessageStrict(teamName, 'worker-1', first.message_id, tempDir))
      .resolves.toMatchObject({ kind: 'valid', message: { body: 'Please review the diff\n' } });

    const second = await teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Follow-up', tempDir);
    await expect(teamReadCanonicalMailboxMessageStrict(teamName, 'worker-1', second.message_id, tempDir))
      .resolves.toMatchObject({ kind: 'valid', message: { body: 'Follow-up' } });
  });

  it('teamSendMessage refuses to overwrite a corrupt canonical mailbox', async () => {
    const mailboxDir = join(teamRoot(), 'mailbox');
    mkdirSync(mailboxDir, { recursive: true });
    const mailboxPath = join(mailboxDir, 'worker-1.json');

    const truncated = '{"worker":"worker-1","messages":[{"message_id":"1"';
    writeFileSync(mailboxPath, truncated);
    await expect(teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', tempDir))
      .rejects.toThrow(/invalid_persisted_state/);
    expect(readFileSync(mailboxPath, 'utf8')).toBe(truncated);

    const nonArray = '{"worker":"worker-1","messages":{}}';
    writeFileSync(mailboxPath, nonArray);
    await expect(teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', tempDir))
      .rejects.toThrow(/invalid_persisted_state/);
    expect(readFileSync(mailboxPath, 'utf8')).toBe(nonArray);
    expect(existsSync(mailboxPath)).toBe(true);
  });

  it('a read-only mailbox listing keeps the legacy fallback when the canonical mailbox is corrupt', async () => {
    const mailboxDir = join(teamRoot(), 'mailbox');
    mkdirSync(mailboxDir, { recursive: true });
    writeFileSync(join(mailboxDir, 'worker-1.json'), '{"worker":"worker-1","messages":{}}');
    await expect(teamListMailbox(teamName, 'worker-1', tempDir)).resolves.toEqual([]);
  });

  it('approvals saved under the legacy task-N name stay readable, and a bad id reads as null', async () => {
    const approvalsDir = join(teamRoot(), 'approvals');
    mkdirSync(approvalsDir, { recursive: true });
    writeFileSync(join(approvalsDir, 'task-5.json'), JSON.stringify({
      task_id: 'task-5',
      required: true,
      status: 'approved',
      reviewer: 'leader',
      decision_reason: 'ok',
      decided_at: '2026-12-20T00:00:00.000Z',
    }));
    await expect(teamReadTaskApproval(teamName, '5', tempDir)).resolves.toMatchObject({ status: 'approved' });
    await expect(teamReadTaskApproval(teamName, 'task-5', tempDir)).resolves.toMatchObject({ status: 'approved' });
    await expect(teamReadTaskApproval(teamName, '../config', tempDir)).resolves.toBeNull();
  });
});
