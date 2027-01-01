import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const environmentIsolation = await vi.hoisted(async () => {
  const [{ mkdtempSync: makeTemp, realpathSync: realPath }, { join: pathJoin }, { tmpdir: osTmpdir }] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:os'),
  ]);
  const previous = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    omcHome: process.env.OMC_HOME,
    stateDir: process.env.OMC_STATE_DIR,
  };
  const root = realPath.native(makeTemp(pathJoin(osTmpdir(), 'omc-remote-api-apply-home-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = root;
  delete process.env.OMC_STATE_DIR;
  return { previous, root };
});

const tmuxUtilsMocks = vi.hoisted(() => ({
  tmuxExecAsync: vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })),
  tmuxCmdAsync: vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })),
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../cli/tmux-utils.js')>(),
  tmuxExecAsync: tmuxUtilsMocks.tmuxExecAsync,
  tmuxCmdAsync: tmuxUtilsMocks.tmuxCmdAsync,
}));

import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import { executeTeamApiOperation, type TeamApiEnvelope } from '../api-interop.js';
import { applyRemoteApi, ensureRemoteLeases, type RemoteApiContext } from '../remote-api-apply.js';
import { REMOTE_TASK_LEASE_MS } from '../remote-protocol.js';
import { absPath, TeamPaths } from '../state-paths.js';
import {
  teamClaimTask,
  teamCreateTask,
  teamExtendClaimForQuestion,
  teamListMailbox,
  teamListTasks,
  teamReadTask,
  teamReleaseTaskClaim,
} from '../team-ops.js';

const TEAM = 'apply-team';
const WORKER = 'worker-1';
const PEER = 'worker-2';
const THIRD = 'worker-3';
const ATTEMPT = 'attempt-apply-1';
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const JOURNAL = 'remote-applied.json';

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
  restoreEnv('OMC_HOME', environmentIsolation.previous.omcHome);
  restoreEnv('OMC_STATE_DIR', environmentIsolation.previous.stateDir);
});

function tempDir(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-api-apply-')));
}

function journalFile(cwd: string): string {
  return join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), JOURNAL);
}

function readJournal(cwd: string): { last_seq: number; applying: unknown; replies: Array<{ seq: number; id: string; reply: TeamApiEnvelope }> } {
  return JSON.parse(readFileSync(journalFile(cwd), 'utf8'));
}

function writeJournal(cwd: string, journal: unknown): void {
  mkdirSync(dirname(journalFile(cwd)), { recursive: true });
  writeFileSync(journalFile(cwd), JSON.stringify(journal, null, 2), 'utf8');
}

async function writeTeam(cwd: string, workers: string[], extra: Record<string, unknown> = {}): Promise<void> {
  const root = absPath(cwd, TeamPaths.root(TEAM));
  for (const dir of ['tasks', 'mailbox', 'events']) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(absPath(cwd, TeamPaths.config(TEAM)), JSON.stringify({
    name: TEAM,
    task: 'remote api apply',
    agent_type: 'executor',
    worker_count: workers.length,
    max_workers: 20,
    tmux_session: 'apply-session',
    workers: workers.map((name, index) => ({ name, index: index + 1, role: 'executor', assigned_tasks: [] })),
    created_at: '2026-03-06T00:00:00.000Z',
    next_task_id: 1,
    ...extra,
  }, null, 2));
}

async function createTask(cwd: string, subject: string): Promise<string> {
  await teamCreateTask(TEAM, { subject, description: `${subject} description`, status: 'pending' }, cwd);
  const task = (await teamListTasks(TEAM, cwd)).find((entry) => entry.subject === subject);
  if (!task) throw new Error(`task ${subject} was not created`);
  return task.id;
}

function context(cwd: string, overrides: Partial<RemoteApiContext> = {}): RemoteApiContext {
  return {
    teamName: TEAM,
    workerName: WORKER,
    cwd,
    launchAttemptId: ATTEMPT,
    untilDrained: false,
    checkBranch: () => Promise.resolve(),
    ...overrides,
  };
}

async function apply(
  cwd: string,
  seq: number,
  id: string,
  op: string,
  args: Record<string, unknown>,
  overrides: Partial<RemoteApiContext> = {},
): Promise<TeamApiEnvelope> {
  const outcome = await applyRemoteApi({ seq, id, op, args }, context(cwd, overrides));
  if (outcome.kind !== 'reply') throw new Error('the request was deferred');
  return outcome.reply;
}

describe('applyRemoteApi', () => {
  let cwd: string;

  beforeEach(async () => {
    tmuxUtilsMocks.tmuxExecAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    tmuxUtilsMocks.tmuxCmdAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = ATTEMPT;
    delete process.env.OMC_TEAM_TASK_LEASE_MS;
    cwd = tempDir();
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'ignore' });
    await writeTeam(cwd, [WORKER, PEER, THIRD]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    restoreEnv('OMC_WORKER_LAUNCH_ATTEMPT_ID', undefined);
    await rm(cwd, { recursive: true, force: true });
  });

  it('answers a repeated request with the same reply and writes one message', async () => {
    const args = { team_name: TEAM, from_worker: WORKER, to_worker: PEER, body: 'hello' };
    const first = await apply(cwd, 1, '11111111-1111-4111-8111-111111111111', 'send-message', args);
    const second = await apply(cwd, 1, '11111111-1111-4111-8111-111111111111', 'send-message', args);

    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(await teamListMailbox(TEAM, PEER, cwd)).toHaveLength(1);
  });

  it('runs a request again after a stop during its run, and still writes one message', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    writeJournal(cwd, { last_seq: 1, applying: { seq: 1, id, op: 'send-message' }, replies: [] });

    const reply = await apply(cwd, 1, id, 'send-message', { team_name: TEAM, from_worker: WORKER, to_worker: PEER, body: 'again' });

    expect(reply.ok).toBe(true);
    expect(await teamListMailbox(TEAM, PEER, cwd)).toHaveLength(1);
    expect(readJournal(cwd).applying).toBeNull();
  });

  it('answers a request older than the last one started with reply_expired, without running it', async () => {
    await apply(cwd, 1, '33333333-3333-4333-8333-333333333333', 'send-message', { team_name: TEAM, from_worker: WORKER, to_worker: PEER, body: 'a' });
    await apply(cwd, 2, '44444444-4444-4444-8444-444444444444', 'send-message', { team_name: TEAM, from_worker: WORKER, to_worker: PEER, body: 'b' });

    const late = await apply(cwd, 1, '55555555-5555-4555-8555-555555555555', 'send-message', { team_name: TEAM, from_worker: WORKER, to_worker: PEER, body: 'late' });

    expect(late).toMatchObject({ ok: false, error: { code: 'reply_expired' } });
    expect(await teamListMailbox(TEAM, PEER, cwd)).toHaveLength(2);
  });

  it('keeps at most 200 replies, so a request whose reply was dropped is reply_expired', async () => {
    const replies = Array.from({ length: 200 }, (_entry, index) => ({
      seq: index + 1,
      id: `old-${index}`,
      reply: { ok: true, operation: 'get-summary', data: {} },
    }));
    writeJournal(cwd, { last_seq: 200, applying: null, replies });

    const reply = await apply(cwd, 201, 'new-request', 'read-config', { team_name: TEAM });

    expect(reply.ok).toBe(true);
    const journal = readJournal(cwd);
    expect(journal.replies).toHaveLength(200);
    expect(journal.replies[0]?.id).toBe('old-1');
    const dropped = await apply(cwd, 1, 'old-0', 'read-config', { team_name: TEAM });
    expect(dropped).toMatchObject({ ok: false, error: { code: 'reply_expired' } });
  });

  it.skipIf(process.platform === 'win32')('keeps the journal readable by its owner only', async () => {
    await apply(cwd, 1, '66666666-6666-4666-8666-666666666666', 'read-config', { team_name: TEAM });

    expect(statSync(journalFile(cwd)).mode & 0o777).toBe(0o600);
  });

  it('refuses operations outside the allowlist and writes nothing', async () => {
    const reply = await apply(cwd, 1, '77777777-7777-4777-8777-777777777777', 'create-task', { team_name: TEAM, subject: 'x', description: 'y' });

    expect(reply).toMatchObject({ ok: false, operation: 'create-task', error: { code: 'op_not_allowed' } });
    expect(await teamListTasks(TEAM, cwd)).toHaveLength(0);
  });

  it('refuses a request for another team, sender, or worker', async () => {
    const other = await apply(cwd, 1, '88888888-8888-4888-8888-888888888888', 'mailbox-list', { team_name: 'other-team', worker: WORKER });
    const foreignSender = await apply(cwd, 2, '99999999-9999-4999-8999-999999999999', 'send-message', { team_name: TEAM, from_worker: PEER, to_worker: WORKER, body: 'x' }, {
      workerName: THIRD,
    });
    const foreignWorker = await apply(cwd, 3, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'mailbox-list', { team_name: TEAM, worker: PEER });

    expect(other).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
    expect(foreignSender).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
    expect(foreignWorker).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
    expect(await teamListMailbox(TEAM, WORKER, cwd)).toHaveLength(0);
  });

  it('refuses changes to a task the worker does not own, and leaves the task unchanged', async () => {
    const taskId = await createTask(cwd, 'Peer task');
    await teamClaimTask(TEAM, taskId, PEER, null, cwd);
    const before = await teamReadTask(TEAM, taskId, cwd);
    const token = before?.claim?.token ?? '';

    const transition = await apply(cwd, 1, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'transition-task-status', {
      team_name: TEAM, task_id: taskId, from: 'in_progress', to: 'completed', claim_token: token,
    });
    const renew = await apply(cwd, 2, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'renew-task-claim', {
      team_name: TEAM, task_id: taskId, claim_token: token, worker: WORKER,
    });
    const release = await apply(cwd, 3, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'release-task-claim', {
      team_name: TEAM, task_id: taskId, claim_token: token, worker: WORKER,
    });
    const checkpoint = await apply(cwd, 4, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'write-task-checkpoint', {
      team_name: TEAM, task_id: taskId, worker: WORKER, claim_token: token, task_version: 1, sequence: 1, resume_payload: {},
    });

    for (const reply of [transition, renew, release, checkpoint]) {
      expect(reply).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
    }
    expect(await teamReadTask(TEAM, taskId, cwd)).toMatchObject({ status: 'in_progress', owner: PEER, claim: { owner: PEER, token } });
  });

  it('strips the claim token of another worker from read-task and list-tasks, and keeps its own', async () => {
    const peerTask = await createTask(cwd, 'Peer task');
    const ownTask = await createTask(cwd, 'Own task');
    await teamClaimTask(TEAM, peerTask, PEER, null, cwd);
    const own = await teamClaimTask(TEAM, ownTask, WORKER, null, cwd);
    if (!own.ok) throw new Error(`claim failed: ${own.error}`);

    const read = await apply(cwd, 1, 'f0000000-0000-4000-8000-000000000001', 'read-task', { team_name: TEAM, task_id: peerTask });
    const list = await apply(cwd, 2, 'f0000000-0000-4000-8000-000000000002', 'list-tasks', { team_name: TEAM });

    expect(read.ok && (read.data.task as { claim: Record<string, unknown> }).claim).toMatchObject({ owner: PEER });
    expect(read.ok && (read.data.task as { claim: Record<string, unknown> }).claim).not.toHaveProperty('token');
    const tasks = list.ok ? (list.data.tasks as Array<{ id: string; claim?: Record<string, unknown> }>) : [];
    expect(tasks.find((task) => task.id === peerTask)?.claim).not.toHaveProperty('token');
    expect(tasks.find((task) => task.id === ownTask)?.claim).toMatchObject({ token: own.claimToken });
  });

  it('returns the same claim and token when the worker claims again in the same launch attempt', async () => {
    const taskId = await createTask(cwd, 'Claim task');
    const first = await apply(cwd, 1, 'a1000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });
    if (!first.ok) throw new Error(`claim failed: ${first.error.message}`);
    const token = (first.data as { claimToken: string }).claimToken;

    // A stop during the second claim leaves its request marked as applying; its run claims the same task again.
    writeJournal(cwd, { ...readJournal(cwd), last_seq: 2, applying: { seq: 2, id: 'a1000000-0000-4000-8000-000000000002', op: 'claim-task' } });
    const again = await apply(cwd, 2, 'a1000000-0000-4000-8000-000000000002', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });

    expect(again).toMatchObject({ ok: true, data: { ok: true, claimToken: token } });
  });

  it('completes a task only after the branch check passes, and a failed check keeps it in progress', async () => {
    const taskId = await createTask(cwd, 'Branch task');
    const claimed = await apply(cwd, 1, 'b2000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error.message}`);
    const token = (claimed.data as { claimToken: string }).claimToken;
    const transition = { team_name: TEAM, task_id: taskId, from: 'in_progress', to: 'completed', claim_token: token };

    const refused = await apply(cwd, 2, 'b2000000-0000-4000-8000-000000000002', 'transition-task-status', transition, {
      checkBranch: () => Promise.reject(new RemoteError('remote_history_rewritten', 'the branch was rewritten')),
    });

    expect(refused).toMatchObject({ ok: false, error: { code: 'remote_history_rewritten' } });
    expect(await teamReadTask(TEAM, taskId, cwd)).toMatchObject({ status: 'in_progress' });

    const done = await apply(cwd, 3, 'b2000000-0000-4000-8000-000000000003', 'transition-task-status', transition);
    expect(done).toMatchObject({ ok: true, data: { ok: true, task: { status: 'completed' } } });
  });

  it('answers a transition to the status the task already has with success', async () => {
    const taskId = await createTask(cwd, 'Done task');
    const claimed = await apply(cwd, 1, 'c3000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error.message}`);
    const token = (claimed.data as { claimToken: string }).claimToken;
    const transition = { team_name: TEAM, task_id: taskId, from: 'in_progress', to: 'completed', claim_token: token };
    await apply(cwd, 2, 'c3000000-0000-4000-8000-000000000002', 'transition-task-status', transition);

    const repeated = await apply(cwd, 3, 'c3000000-0000-4000-8000-000000000003', 'transition-task-status', transition);

    expect(repeated).toMatchObject({ ok: true, data: { ok: true, task: { id: taskId, status: 'completed' } } });
  });

  it('answers a release cut off by a stop of the leader with success once the task has no claim', async () => {
    const taskId = await createTask(cwd, 'Released task');
    const peerTaskId = await createTask(cwd, 'Peer released task');
    const claimed = await apply(cwd, 1, '1a000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error.message}`);
    const token = (claimed.data as { claimToken: string }).claimToken;
    const peerClaimed = await teamClaimTask(TEAM, peerTaskId, PEER, null, cwd);
    if (!peerClaimed.ok) throw new Error(`claim failed: ${peerClaimed.error}`);

    // The release ran, then the leader stopped before it kept the reply: the journal still marks the request as applying.
    await teamReleaseTaskClaim(TEAM, taskId, token, WORKER, cwd);
    writeJournal(cwd, { ...readJournal(cwd), last_seq: 2, applying: { seq: 2, id: '1a000000-0000-4000-8000-000000000002', op: 'release-task-claim' } });
    const released = await apply(cwd, 2, '1a000000-0000-4000-8000-000000000002', 'release-task-claim', {
      team_name: TEAM, task_id: taskId, claim_token: token, worker: WORKER,
    });
    expect(released).toMatchObject({ ok: true, data: { ok: true, task: { id: taskId, status: 'pending' } } });

    // A claim another worker holds is not released, even when the request is run again after a stop.
    writeJournal(cwd, { ...readJournal(cwd), last_seq: 3, applying: { seq: 3, id: '1a000000-0000-4000-8000-000000000003', op: 'release-task-claim' } });
    const foreign = await apply(cwd, 3, '1a000000-0000-4000-8000-000000000003', 'release-task-claim', {
      team_name: TEAM, task_id: peerTaskId, claim_token: peerClaimed.claimToken, worker: WORKER,
    });
    expect(foreign).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
    expect(await teamReadTask(TEAM, peerTaskId, cwd)).toMatchObject({ status: 'in_progress', owner: PEER });

    // A new request to release the task, which holds no claim now, is refused.
    const repeated = await apply(cwd, 4, '1a000000-0000-4000-8000-000000000004', 'release-task-claim', {
      team_name: TEAM, task_id: taskId, claim_token: token, worker: WORKER,
    });
    expect(repeated).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
  });

  it('notifies the leader when a remote failure blocks the task', async () => {
    await writeTeam(cwd, [WORKER, PEER, THIRD], { task_failure_limit: 1 });
    const taskId = await createTask(cwd, 'Failing task');
    const claimed = await apply(cwd, 1, '1b000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error.message}`);
    const token = (claimed.data as { claimToken: string }).claimToken;

    const failed = await apply(cwd, 2, '1b000000-0000-4000-8000-000000000002', 'transition-task-status', {
      team_name: TEAM, task_id: taskId, from: 'in_progress', to: 'failed', claim_token: token, error: 'tests red',
    });

    expect(failed).toMatchObject({ ok: true, data: { ok: true, task: { status: 'failed' } } });
    expect(await teamListMailbox(TEAM, 'leader-fixed', cwd)).toEqual([expect.objectContaining({
      from_worker: WORKER,
      to_worker: 'leader-fixed',
      body: expect.stringContaining(`Task ${taskId} failed 1 times and is not handed out again.`),
    })]);
  });

  it('defers the request while a recovery of this worker runs, and writes no journal', async () => {
    await writeTeam(cwd, [WORKER, PEER, THIRD], {
      active_recovery: {
        request_id: 'request-a', recovery_id: 'recovery-a', worker_name: WORKER, owner_epoch: 1, owner_nonce: 'owner',
        phase: 'active', state_revision: 3, created_at: '2026-03-06T00:00:00.000Z', updated_at: '2026-03-06T00:00:00.000Z',
      },
    });

    const outcome = await applyRemoteApi({
      seq: 1, id: 'd4000000-0000-4000-8000-000000000001', op: 'read-config', args: { team_name: TEAM },
    }, context(cwd));

    expect(outcome).toEqual({ kind: 'deferred' });
    expect(existsSync(journalFile(cwd))).toBe(false);
  });

  it('refuses claim-task in an untilDrained run', async () => {
    const taskId = await createTask(cwd, 'Drained task');

    const reply = await apply(cwd, 1, 'e5000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER }, {
      untilDrained: true,
    });

    expect(reply).toMatchObject({ ok: false, error: { code: 'op_not_allowed' } });
    expect(await teamReadTask(TEAM, taskId, cwd)).toMatchObject({ status: 'pending' });
  });

  it('renews a claim through renew-task-claim with the full remote lease', async () => {
    const taskId = await createTask(cwd, 'Lease task');
    const claimed = await apply(cwd, 1, 'f6000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error.message}`);
    const token = (claimed.data as { claimToken: string }).claimToken;

    const before = Date.now();
    const renewed = await apply(cwd, 2, 'f6000000-0000-4000-8000-000000000002', 'renew-task-claim', {
      team_name: TEAM, task_id: taskId, claim_token: token, worker: WORKER,
    });

    expect(renewed.ok).toBe(true);
    const leased = Date.parse((await teamReadTask(TEAM, taskId, cwd))?.claim?.leased_until ?? '');
    expect(leased - before).toBeGreaterThanOrEqual(REMOTE_TASK_LEASE_MS);
  });

  it('renews only this worker leases under 25 h left, and leaves other claims', async () => {
    const ownTask = await createTask(cwd, 'Own lease task');
    const peerTask = await createTask(cwd, 'Peer lease task');
    await teamClaimTask(TEAM, ownTask, WORKER, null, cwd);
    await teamClaimTask(TEAM, peerTask, PEER, null, cwd);
    const peerBefore = (await teamReadTask(TEAM, peerTask, cwd))?.claim?.leased_until;

    const renewed = await ensureRemoteLeases(TEAM, WORKER, cwd);
    const leased = Date.parse((await teamReadTask(TEAM, ownTask, cwd))?.claim?.leased_until ?? '');
    const skipped = await ensureRemoteLeases(TEAM, WORKER, cwd, leased - REMOTE_TASK_LEASE_MS + MINUTE_MS);

    expect(renewed).toBe(1);
    expect(leased - Date.now()).toBeGreaterThanOrEqual(REMOTE_TASK_LEASE_MS - MINUTE_MS);
    expect(skipped).toBe(0);
    expect((await teamReadTask(TEAM, peerTask, cwd))?.claim?.leased_until).toBe(peerBefore);
  });

  it('keeps a claim through a 60 minute break when the leases are renewed every 5 minutes', async () => {
    const taskId = await createTask(cwd, 'Break task');
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    const claimed = await apply(cwd, 1, 'a7000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error.message}`);
    const token = (claimed.data as { claimToken: string }).claimToken;

    for (let step = 1; step <= 12; step += 1) {
      vi.setSystemTime(start + step * 5 * MINUTE_MS);
      await ensureRemoteLeases(TEAM, WORKER, cwd);
    }
    vi.setSystemTime(start + 60 * MINUTE_MS);
    const completed = await apply(cwd, 2, 'a7000000-0000-4000-8000-000000000002', 'transition-task-status', {
      team_name: TEAM, task_id: taskId, from: 'in_progress', to: 'completed', claim_token: token,
    });

    expect(completed).toMatchObject({ ok: true, data: { ok: true, task: { status: 'completed' } } });
  });

  it('lets the lease lapse in a 60 minute break when the leases are not renewed', async () => {
    const taskId = await createTask(cwd, 'Lapse task');
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    const claimed = await teamClaimTask(TEAM, taskId, WORKER, null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);

    vi.setSystemTime(start + 60 * MINUTE_MS);
    const late = await apply(cwd, 1, 'b8000000-0000-4000-8000-000000000001', 'transition-task-status', {
      team_name: TEAM, task_id: taskId, from: 'in_progress', to: 'completed', claim_token: claimed.claimToken,
    });

    expect(late).toMatchObject({ ok: true, data: { ok: false, error: 'lease_expired' } });
  });

  it('keeps a claim through a 5 hour break after the worker asked a question', async () => {
    const taskId = await createTask(cwd, 'Question task');
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    const claimed = await apply(cwd, 1, 'c9000000-0000-4000-8000-000000000001', 'claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER });
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error.message}`);
    const token = (claimed.data as { claimToken: string }).claimToken;
    await teamExtendClaimForQuestion(TEAM, WORKER, cwd);

    vi.setSystemTime(start + 5 * HOUR_MS);
    const completed = await apply(cwd, 2, 'c9000000-0000-4000-8000-000000000002', 'transition-task-status', {
      team_name: TEAM, task_id: taskId, from: 'in_progress', to: 'completed', claim_token: token,
    });

    expect(completed).toMatchObject({ ok: true, data: { ok: true, task: { status: 'completed' } } });
  });

  it('writes a message once for a message id given internally, and not for a public message_id', async () => {
    const args = { team_name: TEAM, from_worker: PEER, to_worker: WORKER, body: 'same text' };
    const publicId = '0c000000-0000-4000-8000-000000000001';
    const internalId = '0c000000-0000-4000-8000-000000000002';

    await executeTeamApiOperation('send-message', { ...args, message_id: publicId }, cwd);
    await executeTeamApiOperation('send-message', { ...args, message_id: publicId }, cwd);
    expect(await teamListMailbox(TEAM, WORKER, cwd)).toHaveLength(2);

    await executeTeamApiOperation('send-message', args, cwd, { messageId: internalId });
    await executeTeamApiOperation('send-message', args, cwd, { messageId: internalId });
    expect(await teamListMailbox(TEAM, WORKER, cwd)).toHaveLength(3);
  });

  it('writes one message per recipient of a broadcast with an internal message id, and a repeat adds none', async () => {
    const args = { team_name: TEAM, from_worker: WORKER, body: 'to everyone' };
    const broadcastId = '0d000000-0000-4000-8000-000000000001';

    await executeTeamApiOperation('broadcast', args, cwd, { messageId: broadcastId });
    await executeTeamApiOperation('broadcast', args, cwd, { messageId: broadcastId });

    const peerMessages = await teamListMailbox(TEAM, PEER, cwd);
    const thirdMessages = await teamListMailbox(TEAM, THIRD, cwd);
    expect(peerMessages).toHaveLength(1);
    expect(thirdMessages).toHaveLength(1);
    expect(peerMessages[0]?.message_id).not.toBe(thirdMessages[0]?.message_id);
  });
});
