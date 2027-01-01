import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const tmuxServerSocket = '/tmp/task-failure-notice.sock';
// Same fixture rule as the dispatch suite: the tmux server identity exists only where it can be read.
const tmuxServerProcessStartedAt = process.platform === 'darwin' || process.platform === 'linux'
  ? currentStrictProcessStartIdentity()
  : null;

const tmuxUtilsMocks = vi.hoisted(() => ({
  tmuxExecAsync: vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })),
  tmuxCmdAsync: vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })),
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../cli/tmux-utils.js')>(),
  tmuxExecAsync: tmuxUtilsMocks.tmuxExecAsync,
  tmuxCmdAsync: tmuxUtilsMocks.tmuxCmdAsync,
}));

import { executeTeamApiOperation } from '../api-interop.js';

const TEAM = 'task-failure-notice-team';
const WORKER = 'worker-1';
const NOTICE_MARKER = 'is not handed out again';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;
let nextTaskId = 1;

function teamDir(): string {
  return join(getOmcRoot(cwd), 'state', 'team', TEAM);
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-team-task-failure-notice-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  tmuxUtilsMocks.tmuxExecAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
  tmuxUtilsMocks.tmuxCmdAsync.mockReset().mockResolvedValue({ stdout: `${process.pid}\n`, stderr: '' });
  nextTaskId = 1;

  await mkdir(join(teamDir(), 'tasks'), { recursive: true });
  await mkdir(join(teamDir(), 'mailbox'), { recursive: true });
  await mkdir(join(teamDir(), 'events'), { recursive: true });
  await writeFile(join(teamDir(), 'config.json'), JSON.stringify({
    instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    name: TEAM,
    task: 'task failure notice',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    tmux_session: 'task-failure-notice-session',
    ...(tmuxServerProcessStartedAt ? {
      tmux_server_identity: {
        socket_path: tmuxServerSocket,
        server_pid: process.pid,
        process_started_at: tmuxServerProcessStartedAt,
      },
    } : {}),
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-03-06T00:00:00.000Z',
    next_task_id: 2,
  }, null, 2));
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
  await rm(cwd, { recursive: true, force: true });
});

async function createPendingTask(): Promise<string> {
  const id = String(nextTaskId++);
  await writeFile(join(teamDir(), 'tasks', `task-${id}.json`), JSON.stringify({
    id,
    subject: 'Failure notice check',
    description: 'Exercise the leader notice for a blocked task',
    status: 'pending',
    owner: WORKER,
    created_at: new Date().toISOString(),
    version: 1,
  }, null, 2));
  return id;
}

async function claim(taskId: string): Promise<string> {
  const result = await executeTeamApiOperation('claim-task', {
    team_name: TEAM,
    task_id: taskId,
    worker: WORKER,
  }, cwd);
  if (!result.ok) throw new Error(`claim-task failed: ${JSON.stringify(result)}`);
  const data = result.data as { ok: boolean; claimToken?: string };
  expect(data.ok).toBe(true);
  return data.claimToken!;
}

async function fail(taskId: string, claimToken: string, error: string): Promise<void> {
  const result = await executeTeamApiOperation('transition-task-status', {
    team_name: TEAM,
    task_id: taskId,
    from: 'in_progress',
    to: 'failed',
    claim_token: claimToken,
    error,
  }, cwd);
  if (!result.ok) throw new Error(`transition-task-status failed: ${JSON.stringify(result)}`);
  expect((result.data as { ok: boolean }).ok).toBe(true);
}

/** Bodies of the blocked-task notices in the leader's mailbox. */
async function leaderNotices(): Promise<string[]> {
  const mailboxPath = join(teamDir(), 'mailbox', 'leader-fixed.json');
  if (!existsSync(mailboxPath)) return [];
  const mailbox = JSON.parse(await readFile(mailboxPath, 'utf-8')) as { messages: Array<{ body: string }> };
  return mailbox.messages.map((message) => message.body).filter((body) => body.includes(NOTICE_MARKER));
}

describe('leader notice when a failed task reaches the failure limit', () => {
  it('sends one notice on the failure that blocks the task and none before it', async () => {
    const taskId = await createPendingTask();
    await fail(taskId, await claim(taskId), 'tests red');
    await fail(taskId, await claim(taskId), 'tests red');
    expect(await leaderNotices()).toHaveLength(0);

    await fail(taskId, await claim(taskId), 'migration timed out');
    const notices = await leaderNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(`Task ${taskId} failed 3 times and is not handed out again.`);
    expect(notices[0]).toContain(`omc team retry ${TEAM} ${taskId} --override`);
  });
});
