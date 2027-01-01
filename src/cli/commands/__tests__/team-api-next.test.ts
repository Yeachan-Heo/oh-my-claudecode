import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'fs/promises';
import { realpathSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { teamCommand } from '../team.js';

const LIST_TASKS_NEXT = 'Run omc team api list-tasks to see the task ids.';
const CLAIM_CONFLICT_NEXT = 'Read the task with omc team api read-task. Do not work on a task that another worker holds. If you already have a result for it, do not send it to leader-fixed: the task belongs to another worker.';
const RENEW_INVALID_TRANSITION_NEXT = 'The task is no longer in progress, so this claim cannot be renewed. Read the task with omc team api read-task and do not keep working on it under the old claim. Tell leader-fixed what you have done so far with omc team api send-message.';
const TRANSITION_INVALID_TRANSITION_NEXT = 'Read the task with omc team api read-task. If it is still in_progress, send the transition again with from in_progress and to completed or failed. Otherwise the task is no longer in progress: do not retry the transition. If you still hold its claim, give it back with omc team api release-task-claim; send your result to leader-fixed with omc team api send-message.';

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
  const base = join(getOmcRoot(wd), 'state', 'team', teamName);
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

/** Runs one `omc team api` call without --json and returns what it printed to stdout and stderr. */
async function runApiText(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => stdout.push(parts.map(String).join(' '));
  console.error = (...parts: unknown[]) => stderr.push(parts.map(String).join(' '));
  try {
    await teamCommand(['api', ...args]);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

describe('omc team api next step', () => {
  const TEAM_NAME = 'next-team';
  let wd: string;
  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousOmcHome: string | undefined;
  let previousPluginRoot: string | undefined;
  let previousStateDir: string | undefined;

  beforeEach(async () => {
    wd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-team-api-next-')));
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousOmcHome = process.env.OMC_HOME;
    previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = wd;
    process.env.USERPROFILE = wd;
    process.env.OMC_HOME = join(wd, 'omc-home');
    delete process.env.OMC_STATE_DIR;
    // With the plugin root set, the command becomes the plugin bridge when omc is not on PATH. Unset, it is `omc` on every machine.
    delete process.env.CLAUDE_PLUGIN_ROOT;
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
    if (previousOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousOmcHome;
    if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
    else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    process.exitCode = 0;
  });

  it('adds next from list-tasks when read-task reports task_not_found', async () => {
    const envelope = await runApi(['read-task', '--input', JSON.stringify({ team_name: TEAM_NAME, task_id: '999' })]);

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

  it('gives the read-task step for renew-task-claim on a pending task, and tells leader-fixed what was done', async () => {
    const created = await runApi(['create-task', '--input', JSON.stringify({
      team_name: TEAM_NAME,
      subject: 'Renew pending task',
      description: 'CLI next step test',
    })]);
    const envelope = await runApi(['renew-task-claim', '--input', JSON.stringify({
      team_name: TEAM_NAME,
      task_id: created.data.task.id,
      claim_token: 'stale-token',
      worker: 'worker-1',
    })]);

    expect(envelope.ok).toBe(true);
    expect(envelope.data).toEqual({ ok: false, error: 'invalid_transition' });
    expect(envelope.next).toBe(RENEW_INVALID_TRANSITION_NEXT);
    expect(envelope.next).toContain('Tell leader-fixed what you have done so far with omc team api send-message.');
  });

  it('gives the read-task step for renew-task-claim on a blocked task, and tells leader-fixed what was done', async () => {
    await writeFile(join(getOmcRoot(wd), 'state', 'team', TEAM_NAME, 'tasks', 'task-1.json'), JSON.stringify({
      id: '1',
      subject: 'Blocked task',
      description: 'CLI next step test',
      status: 'blocked',
      created_at: new Date().toISOString(),
      version: 1,
    }));

    const envelope = await runApi(['renew-task-claim', '--input', JSON.stringify({
      team_name: TEAM_NAME,
      task_id: '1',
      claim_token: 'stale-token',
      worker: 'worker-1',
    })]);

    expect(envelope.ok).toBe(true);
    expect(envelope.data).toEqual({ ok: false, error: 'invalid_transition' });
    expect(envelope.next).toBe(RENEW_INVALID_TRANSITION_NEXT);
    expect(envelope.next).toContain('Tell leader-fixed what you have done so far with omc team api send-message.');
  });

  it('gives the in-progress check for invalid_transition from transition-task-status', async () => {
    const created = await runApi(['create-task', '--input', JSON.stringify({
      team_name: TEAM_NAME,
      subject: 'Transition pending task',
      description: 'CLI next step test',
    })]);
    const envelope = await runApi(['transition-task-status', '--input', JSON.stringify({
      team_name: TEAM_NAME,
      task_id: created.data.task.id,
      from: 'in_progress',
      to: 'completed',
      claim_token: 'stale-token',
    })]);

    expect(envelope.ok).toBe(true);
    expect(envelope.data).toEqual({ ok: false, error: 'invalid_transition' });
    expect(envelope.next).toBe(TRANSITION_INVALID_TRANSITION_NEXT);
    expect(envelope.next).toContain('If it is still in_progress, send the transition again');
    expect(envelope.next).toContain('send your result to leader-fixed with omc team api send-message.');
  });

  it('prints the next step to stderr only when read-task fails without --json', async () => {
    const { stdout, stderr } = await runApiText(['read-task', '--input', JSON.stringify({ team_name: TEAM_NAME, task_id: '999' })]);

    expect(stdout).toBe('');
    expect(stderr).toBe(`error operation=read-task code=task_not_found: task_not_found\nnext: ${LIST_TASKS_NEXT}`);
    expect(process.exitCode).toBe(1);
  });

  it('prints the next step to stderr only when claim-task reports claim_conflict without --json', async () => {
    const created = await runApi(['create-task', '--input', JSON.stringify({
      team_name: TEAM_NAME,
      subject: 'Text mode conflict',
      description: 'CLI next step test',
    })]);
    const claimInput = JSON.stringify({ team_name: TEAM_NAME, task_id: created.data.task.id, worker: 'worker-1' });
    await runApi(['claim-task', '--input', claimInput]);

    const { stdout, stderr } = await runApiText(['claim-task', '--input', claimInput]);

    expect(stdout.split('\n')[0]).toBe('ok operation=claim-task');
    expect(JSON.parse(stdout.slice('ok operation=claim-task\n'.length))).toEqual({ ok: false, error: 'claim_conflict' });
    expect(stderr).toBe(`next: ${CLAIM_CONFLICT_NEXT}`);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('prints no next step to stderr after a successful call without --json', async () => {
    const { stdout, stderr } = await runApiText(['list-tasks', '--input', JSON.stringify({ team_name: TEAM_NAME })]);

    expect(stdout.split('\n')[0]).toBe('ok operation=list-tasks');
    expect(JSON.parse(stdout.slice('ok operation=list-tasks\n'.length))).toMatchObject({ count: 0 });
    expect(stderr).toBe('');
    expect(process.exitCode ?? 0).toBe(0);
  });
});
