import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { teamCommand } from '../team.js';

const LIST_TASKS_NEXT = 'Run omc team api list-tasks to see the task ids.';
const CLAIM_CONFLICT_NEXT = 'Read the task with omc team api read-task. Do not work on a task that another worker holds.';

/** Helper: capture console.log output during a callback */
async function captureLog(fn: () => Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console.log = originalLog;
  }
  return logs;
}

/** Helper: init minimal team state on disk */
async function initTeamState(teamName: string, wd: string): Promise<void> {
  const base = join(wd, '.omc', 'state', 'team', teamName);
  await mkdir(join(base, 'tasks'), { recursive: true });
  await mkdir(join(base, 'workers', 'worker-1'), { recursive: true });
  await mkdir(join(base, 'mailbox'), { recursive: true });
  await mkdir(join(base, 'events'), { recursive: true });
  await writeFile(join(base, 'config.json'), JSON.stringify({
    name: teamName,
    task: 'test',
    agent_type: 'executor',
    worker_count: 1,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: new Date().toISOString(),
    tmux_session: 'test-session:0',
  }));
}

/** Runs one `omc team api` call with --json and returns the parsed envelope. */
async function runApi(args: string[]): Promise<Record<string, any>> {
  const logs = await captureLog(() => teamCommand(['api', ...args, '--json']));
  return JSON.parse(logs[0]);
}

describe('omc team api next step', () => {
  const TEAM_NAME = 'next-team';
  let wd: string;
  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-api-next-'));
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = wd;
    process.env.USERPROFILE = wd;
    delete process.env.OMC_STATE_DIR;
    process.chdir(wd);
    await initTeamState(TEAM_NAME, wd);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(wd, { recursive: true, force: true }).catch(() => {});
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    process.exitCode = 0;
  });

  it('adds next from list-tasks when read-task reports task_not_found', async () => {
    const envelope = await runApi(['read-task', '--input', JSON.stringify({ team_name: TEAM_NAME, task_id: 'missing' })]);

    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe('task_not_found');
    expect(envelope.next).toBe(LIST_TASKS_NEXT);
  });

  it('adds next to a second claim that returns claim_conflict inside an ok envelope', async () => {
    const created = await runApi(['create-task', '--input', JSON.stringify({
      team_name: TEAM_NAME,
      subject: 'Next step task',
      description: 'CLI next step test',
    })]);
    const taskId = created.data.task.id;
    const claimInput = JSON.stringify({ team_name: TEAM_NAME, task_id: taskId, worker: 'worker-1' });

    const first = await runApi(['claim-task', '--input', claimInput]);
    expect(first.ok).toBe(true);
    expect(first.data.claimToken).toEqual(expect.any(String));
    expect(first.next).toBeUndefined();

    const second = await runApi(['claim-task', '--input', claimInput]);
    expect(second.ok).toBe(true);
    expect(second.data.ok).toBe(false);
    expect(second.data.error).toBe('claim_conflict');
    expect(second.next).toBe(CLAIM_CONFLICT_NEXT);
  });

  it('adds no next key to a successful list-tasks result', async () => {
    const envelope = await runApi(['list-tasks', '--input', JSON.stringify({ team_name: TEAM_NAME })]);

    expect(envelope.ok).toBe(true);
    expect(envelope.data.count).toBe(0);
    expect(Object.keys(envelope)).not.toContain('next');
  });
});
