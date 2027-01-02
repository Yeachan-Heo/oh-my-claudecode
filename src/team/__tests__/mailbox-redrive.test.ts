import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { realpathSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import type { DispatchOutcome } from '../mcp-comm.js';
import type { TeamDispatchRequestInput, TmuxServerIdentity } from '../types.js';
import type { MailboxNotificationTarget } from '../mailbox-notification-guard.js';
import {
  invokeDirectMailboxEffect,
  type DirectMailboxEffectDependencies,
  type TmuxServerIdentityDependencies,
} from '../tmux-session.js';

const mailboxMocks = vi.hoisted(() => ({
  attempt: vi.fn(),
}));

vi.mock('../mcp-comm.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../mcp-comm.js')>(),
  runMailboxNotificationAttempt: mailboxMocks.attempt,
}));

/** The fake leader pane of the one test that types into a pane. */
interface FakePane {
  text: string;
  styled: boolean;
  literals: string[];
  enters: number;
  /** Lines above the field. A text that Enter sent moves there, as the agent shows it. */
  history: string[];
  /** False: Enter clears the field and the sent text leaves no line, so the pane shows no sign that it was sent. */
  showsSentText: boolean;
}

const tmuxFake = vi.hoisted(() => ({ pane: undefined as FakePane | undefined }));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../cli/tmux-utils.js')>(),
  tmuxExecAsync: vi.fn(async (args: string[]) => {
    if (args.includes('list-panes')) return { stdout: '%2\n', stderr: '' };
    if (args.includes('capture-pane')) return { stdout: fakeScreen(), stderr: '' };
    return { stdout: '', stderr: '' };
  }),
  tmuxCmdAsync: vi.fn(async (args: string[]) => {
    if (args.includes('if-shell')) return { stdout: applyGuardedInput(args), stderr: '' };
    if (args.includes('capture-pane')) return { stdout: fakeScreen(), stderr: '' };
    if (args.includes('#{pane_in_mode}')) return { stdout: '0\n', stderr: '' };
    return { stdout: '4242\n', stderr: '' };
  }),
}));

vi.mock('../../features/rate-limit-wait/tmux-detector.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../features/rate-limit-wait/tmux-detector.js')>(),
  providerRunningInPaneAsync: async () => true,
}));

const RULE = '─'.repeat(40);
const LEADER_PANE = '%2';
const redriveIdentity: TmuxServerIdentity = {
  socket_path: '/tmp/omc-redrive-leader.sock',
  server_pid: 4242,
  process_started_at: process.platform === 'darwin' ? 'darwin:4242:123456' : 'linux:fixture:4242',
};

function fakeScreen(): string {
  const pane = tmuxFake.pane;
  if (!pane) return '';
  return [...pane.history, RULE, `❯ ${pane.styled ? '\x1b[0m' : ''}${pane.text}`, RULE, ''].join('\n');
}

function shellWords(command: string): string[] {
  return [...command.matchAll(/'((?:[^']|'"'"')*)'/gu)]
    .map(match => (match[1] ?? '').replace(/'"'"'/gu, "'"));
}

function typeLiteral(text: string): void {
  const pane = tmuxFake.pane;
  if (!pane) return;
  pane.literals.push(text);
  pane.text += text;
}

function pressEnter(): void {
  const pane = tmuxFake.pane;
  if (!pane) return;
  pane.enters += 1;
  if (pane.showsSentText && pane.text !== '') pane.history.push(pane.text);
  pane.text = '';
}

/** Plays a guarded `if-shell` command: its success branch sends the keys, then prints the marker. */
function applyGuardedInput(args: string[]): string {
  const success = args[args.indexOf('if-shell') + 2] ?? '';
  const words = shellWords(success.split('; display-message')[0] ?? '');
  if (words[0] === 'send-keys') {
    if (words.includes('-l')) typeLiteral(words.at(-1) ?? '');
    else if (words.at(-1) === 'Enter') pressEnter();
  }
  const marker = success.match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/u)?.[0];
  return marker ? `${marker}\n` : '';
}

function matchingServerIdentityDependencies(): TmuxServerIdentityDependencies {
  return {
    tmuxQuery: vi.fn(async () => ({ stdout: `${redriveIdentity.server_pid}\n`, stderr: '' })),
    processIdentity: vi.fn(() => redriveIdentity.process_started_at),
    processObservation: vi.fn(() => 'matching' as const),
  };
}

function redriveDependencies(): DirectMailboxEffectDependencies & {
  sendWorker: ReturnType<typeof vi.fn>;
  sendLeader: ReturnType<typeof vi.fn>;
} {
  return {
    sendWorker: vi.fn(async () => true),
    sendLeader: vi.fn(async () => true),
    serverIdentityDependencies: matchingServerIdentityDependencies(),
  };
}

function leaderTarget(): MailboxNotificationTarget {
  return {
    provider: 'tmux',
    providerTarget: 'dispatch-session:workers',
    recipient: 'leader-fixed',
    recipientRole: 'leader',
    paneId: LEADER_PANE,
    workerIndex: undefined,
    tmuxServerIdentity: redriveIdentity,
  };
}

import { redriveMailboxNotifications } from '../mailbox-redrive.js';
import {
  enqueueDispatchRequest,
  listDispatchRequests,
  markDispatchRequestNotified,
  patchPendingDispatchReason,
} from '../dispatch-queue.js';

const teamName = 'redrive-team';
const okOutcome: DispatchOutcome = { ok: true, transport: 'tmux_send_keys', reason: 'worker_pane_notified' };
const failedOutcome: DispatchOutcome = { ok: false, transport: 'tmux_send_keys', reason: 'trust_prompt_pending' };

function teamStatePath(cwd: string, ...segments: string[]): string {
  return join(getOmcRoot(cwd), 'state', 'team', teamName, ...segments);
}

function requestInput(toWorker: string, messageId: string, paneId: string, lastReason: string): TeamDispatchRequestInput {
  return {
    kind: 'mailbox',
    to_worker: toWorker,
    pane_id: paneId,
    trigger_message: `trigger-${messageId}`,
    message_id: messageId,
    last_reason: lastReason,
  };
}

describe('mailbox redrive', () => {
  let cwd: string;
  let base: number;
  let previousHome: string | undefined;
  let previousOmcHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousMailRetry: string | undefined;
  let previousLeaderDraftGuard: string | undefined;

  async function writeTeamConfig(
    workers: Array<{ name: string; pane_id?: string; remote?: { host: string; workspace: string; worker_id: string } }>,
    leaderPaneId?: string,
  ): Promise<void> {
    await writeFile(teamStatePath(cwd, 'config.json'), JSON.stringify({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: teamName,
      task: 'redrive',
      agent_type: 'executor',
      worker_count: workers.length,
      max_workers: 20,
      tmux_session: 'redrive-session',
      ...(leaderPaneId ? { leader_pane_id: leaderPaneId } : {}),
      workers: workers.map((worker, index) => ({
        name: worker.name,
        index: index + 1,
        role: 'executor',
        assigned_tasks: [],
        ...(worker.pane_id ? { pane_id: worker.pane_id } : {}),
        ...(worker.remote ? { remote: worker.remote } : {}),
      })),
      created_at: '2026-03-06T00:00:00.000Z',
      next_task_id: 2,
    }, null, 2));
  }

  async function writeWorkerMailbox(worker: string, messages: Array<{ message_id: string; createdAt: number }>): Promise<void> {
    await writeFile(teamStatePath(cwd, 'mailbox', `${worker}.json`), JSON.stringify({
      worker,
      messages: messages.map((message) => ({
        message_id: message.message_id,
        from_worker: 'leader-fixed',
        to_worker: worker,
        body: 'Read the task.',
        created_at: new Date(message.createdAt).toISOString(),
      })),
    }, null, 2));
  }

  beforeEach(async () => {
    mailboxMocks.attempt.mockReset().mockResolvedValue(okOutcome);
    base = Date.now();
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-mailbox-redrive-')));
    previousHome = process.env.HOME;
    previousOmcHome = process.env.OMC_HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousMailRetry = process.env.OMC_TEAM_MAIL_RETRY;
    previousLeaderDraftGuard = process.env.OMC_TEAM_LEADER_DRAFT_GUARD;
    process.env.HOME = cwd;
    process.env.USERPROFILE = cwd;
    process.env.OMC_HOME = join(cwd, 'omc-home');
    process.env.OMC_TEAM_MAIL_RETRY = '1';
    delete process.env.OMC_TEAM_LEADER_DRAFT_GUARD;

    await mkdir(teamStatePath(cwd, 'tasks'), { recursive: true });
    await mkdir(teamStatePath(cwd, 'mailbox'), { recursive: true });
    await mkdir(teamStatePath(cwd, 'events'), { recursive: true });
    await writeTeamConfig([{ name: 'worker-1', pane_id: '%1' }]);
  });

  afterEach(async () => {
    vi.useRealTimers();
    tmuxFake.pane = undefined;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousOmcHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = previousOmcHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousMailRetry === undefined) delete process.env.OMC_TEAM_MAIL_RETRY;
    else process.env.OMC_TEAM_MAIL_RETRY = previousMailRetry;
    if (previousLeaderDraftGuard === undefined) delete process.env.OMC_TEAM_LEADER_DRAFT_GUARD;
    else process.env.OMC_TEAM_LEADER_DRAFT_GUARD = previousLeaderDraftGuard;
    await rm(cwd, { recursive: true, force: true });
  });

  it('retries a request that waited for a trust decision for more than 35 s with one attempt', async () => {
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'trust_prompt_pending'), cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });

    expect(result).toEqual({ attempted: 1, notified: 1 });
    expect(mailboxMocks.attempt).toHaveBeenCalledTimes(1);
    expect(mailboxMocks.attempt).toHaveBeenCalledWith(expect.objectContaining({
      teamName,
      recipient: 'worker-1',
      triggerMessage: 'trigger-msg-1',
    }), expect.objectContaining({ readGuard: expect.any(Function) }));
  });

  it('makes no attempt for a request that is less than 30 s old', async () => {
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'trust_prompt_pending'), cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 10_000 });

    expect(result).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).not.toHaveBeenCalled();
  });

  it('makes no attempt for a fresh request that no attempt has touched and leaves it pending', async () => {
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'notification_not_started'), cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 10_000 });

    expect(result).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).not.toHaveBeenCalled();
    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ message_id: 'msg-1', status: 'pending', last_reason: 'notification_not_started' });
  });

  it('makes no attempt while a newer entry of the recipient is inside the gap, with no attempt in this process', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'trust_prompt_pending'), cwd);
    vi.setSystemTime(base + 20_000);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-2', '%1', 'trust_prompt_pending'), cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });

    expect(result).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).not.toHaveBeenCalled();
  });

  it('redrives an older request although a fresh entry of the recipient was never attempted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'trust_prompt_pending'), cwd);
    vi.setSystemTime(base + 10_000);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-2', '%1', 'notification_not_started'), cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });

    expect(result).toEqual({ attempted: 1, notified: 1 });
    expect(mailboxMocks.attempt).toHaveBeenCalledTimes(1);
    expect(mailboxMocks.attempt).toHaveBeenCalledWith(expect.objectContaining({
      recipient: 'worker-1',
      triggerMessage: 'trigger-msg-1',
    }), expect.objectContaining({ readGuard: expect.any(Function) }));
  });

  it('holds back an older request while a fresh attempt of another process is inside the gap', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'trust_prompt_pending'), cwd);
    vi.setSystemTime(base + 10_000);
    const fresh = await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-2', '%1', 'notification_not_started'), cwd);
    await patchPendingDispatchReason(teamName, fresh.request.request_id, 'trust_prompt_pending', cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });

    expect(result).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).not.toHaveBeenCalled();
  });

  it('makes no attempt when the last delivery was uncertain, even an hour later', async () => {
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'notification_delivery_uncertain'), cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 3_600_000 });

    expect(result).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).not.toHaveBeenCalled();
  });

  it('makes no attempt for a request without a reason, even an hour later', async () => {
    await enqueueDispatchRequest(teamName, {
      kind: 'mailbox',
      to_worker: 'worker-1',
      pane_id: '%1',
      trigger_message: 'trigger-msg-1',
      message_id: 'msg-1',
    }, cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 3_600_000 });

    expect(result).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).not.toHaveBeenCalled();
  });

  it('makes no attempt and creates no request without the switch', async () => {
    delete process.env.OMC_TEAM_MAIL_RETRY;
    await writeWorkerMailbox('worker-1', [{ message_id: 'msg-1', createdAt: base }]);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-2', '%1', 'trust_prompt_pending'), cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });

    expect(result).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).not.toHaveBeenCalled();
    expect(await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' })).toHaveLength(1);
  });

  it('creates one request and makes one attempt for an unread message older than 35 s with no request', async () => {
    await writeWorkerMailbox('worker-1', [{ message_id: 'msg-1', createdAt: base }]);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });

    expect(result).toEqual({ attempted: 1, notified: 1 });
    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ message_id: 'msg-1', pane_id: '%1', last_reason: 'notification_not_started' });
    expect(mailboxMocks.attempt).toHaveBeenCalledTimes(1);
    expect(mailboxMocks.attempt).toHaveBeenCalledWith(expect.objectContaining({ requestId: requests[0]?.request_id }), expect.objectContaining({ readGuard: expect.any(Function) }));
  });

  it('makes one attempt for the oldest of three pending requests and none for the rest after a success', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'trust_prompt_pending'), cwd);
    vi.setSystemTime(base + 5);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-2', '%1', 'trust_prompt_pending'), cwd);
    vi.setSystemTime(base + 10);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-3', '%1', 'trust_prompt_pending'), cwd);
    const oldest = (await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' }))
      .find((request) => request.message_id === 'msg-1');
    mailboxMocks.attempt.mockImplementationOnce(async (params: { teamName: string; requestId: string; cwd: string }) => {
      await markDispatchRequestNotified(params.teamName, params.requestId, {}, params.cwd);
      return okOutcome;
    });

    const first = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });
    const second = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 70_000 });

    expect(first).toEqual({ attempted: 1, notified: 1 });
    expect(second).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).toHaveBeenCalledTimes(1);
    expect(mailboxMocks.attempt).toHaveBeenCalledWith(expect.objectContaining({ requestId: oldest?.request_id }), expect.objectContaining({ readGuard: expect.any(Function) }));
  });

  it('marks a remote recipient notified after its pending request is redriven, so the next call makes no attempt', async () => {
    await writeTeamConfig([{
      name: 'worker-1',
      pane_id: '%1',
      remote: { host: 'build', workspace: '/srv/app', worker_id: 'redrive-team-worker-1' },
    }]);
    await writeWorkerMailbox('worker-1', [{ message_id: 'msg-1', createdAt: base }]);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'trust_prompt_pending'), cwd);

    const first = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });
    const second = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 70_000 });

    expect(first).toEqual({ attempted: 1, notified: 1 });
    expect(second).toEqual({ attempted: 0, notified: 0 });
    expect(mailboxMocks.attempt).not.toHaveBeenCalled();
    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ message_id: 'msg-1', status: 'notified' });
    const mailbox = JSON.parse(await readFile(teamStatePath(cwd, 'mailbox', 'worker-1.json'), 'utf8')) as {
      messages: Array<{ message_id: string; notified_at?: string }>;
    };
    expect(mailbox.messages.find((message) => message.message_id === 'msg-1')?.notified_at).toEqual(expect.any(String));
  });

  it('retargets a pending request to the configured pane before the attempt', async () => {
    await writeTeamConfig([{ name: 'worker-1', pane_id: '%new' }]);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%old', 'trust_prompt_pending'), cwd);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });

    expect(result).toEqual({ attempted: 1, notified: 1 });
    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests[0]).toMatchObject({ pane_id: '%new', last_reason: 'trust_prompt_pending' });
    expect(mailboxMocks.attempt).toHaveBeenCalledTimes(1);
  });

  it('attempts the worker before the leader', async () => {
    await writeTeamConfig([{ name: 'worker-1', pane_id: '%1' }], LEADER_PANE);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(base);
    await enqueueDispatchRequest(teamName, requestInput('leader-fixed', 'msg-leader', LEADER_PANE, 'leader_draft_pending'), cwd);
    vi.setSystemTime(base + 5);
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-worker', '%1', 'trust_prompt_pending'), cwd);
    mailboxMocks.attempt.mockResolvedValueOnce(failedOutcome);

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });

    expect(result).toEqual({ attempted: 2, notified: 1 });
    expect(mailboxMocks.attempt.mock.calls.map((call) => call[0].recipient)).toEqual(['worker-1', 'leader-fixed']);
  });

  it('returns after 5 s while a started attempt runs to its end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await enqueueDispatchRequest(teamName, requestInput('worker-1', 'msg-1', '%1', 'trust_prompt_pending'), cwd);
    let finishAttempt: (outcome: DispatchOutcome) => void = () => {};
    let attemptFinished = false;
    mailboxMocks.attempt.mockImplementationOnce(() => new Promise<DispatchOutcome>((resolve) => {
      finishAttempt = (outcome) => {
        attemptFinished = true;
        resolve(outcome);
      };
    }));

    const pending = redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });
    while (mailboxMocks.attempt.mock.calls.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const concurrent = await redriveMailboxNotifications(teamName, cwd, { now: () => base + 35_000 });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(pending).resolves.toEqual({ attempted: 1, notified: 0 });
    expect(concurrent).toEqual({ attempted: 0, notified: 0 });
    expect(attemptFinished).toBe(false);

    finishAttempt(okOutcome);
    while (!attemptFinished) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(mailboxMocks.attempt).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('holds a leader message while its draft stays in the field, then types it once the draft is gone', async () => {
    await writeTeamConfig([{ name: 'worker-1', pane_id: '%1' }], LEADER_PANE);
    const pane: FakePane = { text: 'my draft', styled: true, literals: [], enters: 0, history: [], showsSentText: true };
    tmuxFake.pane = pane;
    const deps = redriveDependencies();

    const refused = await invokeDirectMailboxEffect(leaderTarget(), 'trigger-msg-leader', deps, { retry: true });
    expect(refused).toEqual({ kind: 'not_attempted', reason: 'leader_draft_pending' });
    expect(pane.literals).toEqual([]);
    await enqueueDispatchRequest(teamName, requestInput('leader-fixed', 'msg-leader', LEADER_PANE, 'leader_draft_pending'), cwd);

    pane.text = '';
    mailboxMocks.attempt.mockImplementationOnce(async (params: { triggerMessage: string }) => {
      const effect = await invokeDirectMailboxEffect(leaderTarget(), params.triggerMessage, deps, { mode: 'type_and_submit', retry: true });
      return effect.kind === 'confirmed' ? okOutcome : failedOutcome;
    });

    const result = await redriveMailboxNotifications(teamName, cwd, { now: () => Date.now() + 35_000 });

    expect(result).toEqual({ attempted: 1, notified: 1 });
    expect(pane.literals).toEqual(['[OMC_TMUX_INJECT] trigger-msg-leader']);
    expect(pane.enters).toBe(1);
  });

  it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('reports a leader text that leaves the field with no sign of Enter as unconfirmed, and does not type it again', async () => {
    await writeTeamConfig([{ name: 'worker-1', pane_id: '%1' }], LEADER_PANE);
    const pane: FakePane = { text: '', styled: true, literals: [], enters: 0, history: [], showsSentText: false };
    tmuxFake.pane = pane;

    const effect = await invokeDirectMailboxEffect(leaderTarget(), 'trigger-msg-leader', redriveDependencies(), { mode: 'type_and_submit', retry: true });

    expect(effect).toEqual({
      kind: 'attempted_unconfirmed',
      transport: 'tmux_send_keys',
      reason: 'notification_delivery_uncertain',
      cause: 'vanished',
    });
    expect(pane.literals).toEqual(['[OMC_TMUX_INJECT] trigger-msg-leader']);
    expect(pane.enters).toBe(1);
  });
});
