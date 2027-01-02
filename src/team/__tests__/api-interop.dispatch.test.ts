import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'fs/promises';
import { existsSync, realpathSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';

const tmuxServerSocket = '/tmp/dispatch-session.sock';
// This suite cannot inject the native process probe through the public API.
// Keep tmux authority absent on unsupported platforms instead of inventing it.
const tmuxServerProcessStartedAt = process.platform === 'darwin' || process.platform === 'linux'
  ? currentStrictProcessStartIdentity()
  : null;
const supportsStrictTmuxFixture = tmuxServerProcessStartedAt !== null;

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
import { listDispatchRequests } from '../dispatch-queue.js';
import { leaderAnswerCommand, leaderMarkDeliveredCommand } from '../mailbox-unread.js';

function mockOwnedTmuxPanes(...paneIds: string[]): void {
  tmuxUtilsMocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
    if (args.includes('list-panes')) return { stdout: `${paneIds.join('\n')}\n`, stderr: '' };
    if (args.includes('display-message')) return { stdout: '0\n', stderr: '' };
    if (args.includes('capture-pane')) return { stdout: '❯\n', stderr: '' };
    return { stdout: '', stderr: '' };
  });
  tmuxUtilsMocks.tmuxCmdAsync.mockImplementation(async (args: string[]) => {
    const marker = args.join(' ').match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)?.[0];
    if (marker) return { stdout: `${marker}\n`, stderr: '' };
    return { stdout: `${process.pid}\n`, stderr: '' };
  });
}

/** The tmux calls that send keys, from either mocked tmux runner. */
function sendKeysCalls(): string[][] {
  return [...tmuxUtilsMocks.tmuxCmdAsync.mock.calls, ...tmuxUtilsMocks.tmuxExecAsync.mock.calls]
    .map(([args]) => args)
    .filter((args) => args.some((arg) => arg.includes('send-keys')));
}

function teamStatePath(cwd: string, teamName: string, ...segments: string[]): string {
  return join(getOmcRoot(cwd), 'state', 'team', teamName, ...segments);
}

describe('team api dispatch-aware messaging', () => {
  let cwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousOmcStateDir: string | undefined;
  let previousPluginRoot: string | undefined;
  const teamName = 'dispatch-team';

  beforeEach(async () => {
    tmuxUtilsMocks.tmuxExecAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    tmuxUtilsMocks.tmuxCmdAsync.mockReset().mockResolvedValue({ stdout: `${process.pid}\n`, stderr: '' });
    cwd = await mkdtemp(join(tmpdir(), 'omc-team-api-dispatch-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousOmcStateDir = process.env.OMC_STATE_DIR;
    previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    process.env.HOME = cwd;
    process.env.USERPROFILE = cwd;
    delete process.env.OMC_STATE_DIR;
    // The leader read command takes the plugin-bridge prefix when this is set; the assertions expect plain `omc`.
    delete process.env.CLAUDE_PLUGIN_ROOT;

    const base = teamStatePath(cwd, teamName);
    await mkdir(join(base, 'tasks'), { recursive: true });
    await mkdir(join(base, 'mailbox'), { recursive: true });
    await mkdir(join(base, 'events'), { recursive: true });
    await writeFile(join(base, 'config.json'), JSON.stringify({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: teamName,
      task: 'dispatch',
      agent_type: 'executor',
      worker_count: 1,
      max_workers: 20,
      tmux_session: 'dispatch-session',
      ...(tmuxServerProcessStartedAt ? {
        tmux_server_identity: {
          socket_path: tmuxServerSocket,
          server_pid: process.pid,
          process_started_at: tmuxServerProcessStartedAt,
        },
      } : {}),
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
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
    if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
    else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
    await rm(cwd, { recursive: true, force: true });
  });

  it('returns the top-level operation failure for an unknown broadcast team', async () => {
    const result = await executeTeamApiOperation('broadcast', {
      team_name: 'unknown-team',
      from_worker: 'leader-fixed',
      body: 'Unreachable broadcast',
    }, cwd);

    expect(result).toEqual({
      ok: false,
      operation: 'broadcast',
      error: { code: 'operation_failed', message: 'Team unknown-team not found' },
    });
  });
  it('persists leader-fixed messages and leaves a durable pending dispatch request when the leader pane is absent', async () => {
    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'worker-1',
      to_worker: 'leader-fixed',
      body: 'ACK: worker-1 initialized',
    }, cwd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const data = result.data as { message?: { body?: string; message_id?: string } };
    expect(data.message?.body).toBe('ACK: worker-1 initialized');
    expect(typeof data.message?.message_id).toBe('string');

    const mailboxPath = teamStatePath(cwd, teamName, 'mailbox', 'leader-fixed.json');
    expect(existsSync(mailboxPath)).toBe(true);
    const mailbox = JSON.parse(await readFile(mailboxPath, 'utf-8')) as {
      messages: Array<{ message_id: string; body: string; notified_at?: string }>;
    };
    expect(mailbox.messages).toHaveLength(1);
    expect(mailbox.messages[0]?.body).toBe('ACK: worker-1 initialized');
    expect(mailbox.messages[0]?.notified_at).toBeUndefined();

    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'leader-fixed' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.status).toBe('pending');
    expect(requests[0]?.message_id).toBe(data.message?.message_id);
    expect(requests[0]?.last_reason).toBe('leader_pane_missing_deferred');
  });

  it('names the repository-root mailbox by absolute path in the trigger when a leader message sent from a subdirectory fits the injection limit', async () => {
    const repo = join(cwd, 'repo');
    const sub = join(repo, 'pkg');
    await mkdir(sub, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'pipe' });
    const repoReal = realpathSync(repo);
    const subReal = realpathSync(sub);
    const root = join(repoReal, '.omc', 'state', 'team', teamName);
    await mkdir(join(root, 'tasks'), { recursive: true });
    await mkdir(join(root, 'mailbox'), { recursive: true });
    await mkdir(join(root, 'events'), { recursive: true });
    await writeFile(join(root, 'config.json'), JSON.stringify({
      instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      name: teamName,
      task: 'dispatch',
      agent_type: 'executor',
      worker_count: 1,
      max_workers: 20,
      tmux_session: 'dispatch-session',
      leader_cwd: subReal,
      team_state_root: root,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
      created_at: '2026-03-06T00:00:00.000Z',
      next_task_id: 2,
    }, null, 2));

    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'worker-1',
      to_worker: 'leader-fixed',
      body: 'ACK from a subdirectory',
    }, subReal);

    expect(result).toMatchObject({ ok: true, operation: 'send-message' });
    const requests = await listDispatchRequests(teamName, repoReal, { kind: 'mailbox', to_worker: 'leader-fixed' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.trigger_message).toContain(join(root, 'mailbox', 'leader-fixed.json'));
    expect(requests[0]?.trigger_message).not.toContain(join(subReal, '.omc'));
  });

  /** Seeds an initialized repository at `repo` with a team whose leader runs from `leaderCwd`; returns the state root. */
  async function seedLeaderTeam(repo: string, leaderCwd: string): Promise<string> {
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'pipe' });
    const root = join(realpathSync(repo), '.omc', 'state', 'team', teamName);
    await mkdir(join(root, 'tasks'), { recursive: true });
    await mkdir(join(root, 'mailbox'), { recursive: true });
    await mkdir(join(root, 'events'), { recursive: true });
    await writeFile(join(root, 'config.json'), JSON.stringify({
      instance_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      name: teamName,
      task: 'dispatch',
      agent_type: 'executor',
      worker_count: 1,
      max_workers: 20,
      tmux_session: 'dispatch-session',
      leader_cwd: realpathSync(leaderCwd),
      team_state_root: root,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
      created_at: '2026-03-06T00:00:00.000Z',
      next_task_id: 2,
    }, null, 2));
    return root;
  }

  it('names the read command in the trigger when the leader started at the repository root', async () => {
    const repo = join(cwd, 'root-repo');
    await mkdir(repo, { recursive: true });
    const root = await seedLeaderTeam(repo, repo);
    const repoReal = realpathSync(repo);

    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'worker-1',
      to_worker: 'leader-fixed',
      body: 'ACK from the root',
    }, repoReal);

    expect(result).toMatchObject({ ok: true, operation: 'send-message' });
    const requests = await listDispatchRequests(teamName, repoReal, { kind: 'mailbox', to_worker: 'leader-fixed' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.trigger_message).toBe(`1 new msg(s): run omc team api mailbox-list --input '{"team_name":"${teamName}","worker":"leader-fixed"}' --json, act and report progress.`);
    expect(requests[0]?.trigger_message).not.toContain(root);
  });

  it('names the read command instead of an absolute mailbox path that would overflow the leader injection limit', async () => {
    const repo = join(cwd, 'r'.repeat(80));
    const sub = join(repo, 'pkg');
    await mkdir(sub, { recursive: true });
    const root = await seedLeaderTeam(repo, sub);
    const repoReal = realpathSync(repo);

    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'worker-1',
      to_worker: 'leader-fixed',
      body: 'ACK from a long path',
    }, realpathSync(sub));

    expect(result).toMatchObject({ ok: true, operation: 'send-message' });
    const requests = await listDispatchRequests(teamName, repoReal, { kind: 'mailbox', to_worker: 'leader-fixed' });
    expect(requests).toHaveLength(1);
    const trigger = requests[0]?.trigger_message ?? '';
    expect(trigger).toBe(`1 new msg(s): run omc team api mailbox-list --input '{"team_name":"${teamName}","worker":"leader-fixed"}' --json, act and report progress.`);
    expect(trigger).not.toContain(root);
    expect(`[OMC_TMUX_INJECT] ${trigger}`.length).toBeLessThanOrEqual(200);
  });

  it('updates delivered and notified markers on the same canonical mailbox record', async () => {
    const sendResult = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: 'worker-1',
      body: 'Please continue',
    }, cwd);

    expect(sendResult.ok).toBe(true);
    if (!sendResult.ok) return;

    const messageId = (sendResult.data as { message?: { message_id?: string } }).message?.message_id;
    expect(typeof messageId).toBe('string');

    const delivered = await executeTeamApiOperation('mailbox-mark-delivered', {
      team_name: teamName,
      worker: 'worker-1',
      message_id: messageId,
    }, cwd);
    expect(delivered.ok).toBe(true);

    const notified = await executeTeamApiOperation('mailbox-mark-notified', {
      team_name: teamName,
      worker: 'worker-1',
      message_id: messageId,
    }, cwd);
    expect(notified.ok).toBe(true);

    const mailboxPath = teamStatePath(cwd, teamName, 'mailbox', 'worker-1.json');
    const mailbox = JSON.parse(await readFile(mailboxPath, 'utf-8')) as {
      messages: Array<{ message_id: string; delivered_at?: string; notified_at?: string }>;
    };
    const message = mailbox.messages.find((entry) => entry.message_id === messageId);
    expect(typeof message?.delivered_at).toBe('string');
    expect(typeof message?.notified_at).toBe('string');

    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.message_id).toBe(messageId);
    expect(requests[0]?.status).toBe('delivered');
    expect(typeof requests[0]?.notified_at).toBe('string');
    expect(typeof requests[0]?.delivered_at).toBe('string');
  });

  it('uses OMC_TEAM_STATE_ROOT placeholder in mailbox triggers for worktree-backed workers', async () => {
    const configPath = teamStatePath(cwd, teamName, 'config.json');
    await writeFile(configPath, JSON.stringify({
      name: teamName,
      task: 'dispatch',
      agent_type: 'executor',
      worker_count: 1,
      max_workers: 20,
      tmux_session: 'dispatch-session',
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        worktree_path: join(getOmcRoot(cwd), 'worktrees', teamName, 'worker-1'),
      }],
      created_at: '2026-03-06T00:00:00.000Z',
      next_task_id: 2,
    }, null, 2));

    const sendResult = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: 'worker-1',
      body: 'Please continue',
    }, cwd);

    expect(sendResult.ok).toBe(true);

    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.trigger_message).toContain('$OMC_TEAM_STATE_ROOT/mailbox/worker-1.json');
    expect(requests[0]?.trigger_message).toContain('report progress');
  });


  it('routes mailbox notifications using config workers when manifest workers are stale', async () => {
    const base = teamStatePath(cwd, teamName);
    await writeFile(join(base, 'manifest.json'), JSON.stringify({
      schema_version: 2,
      name: teamName,
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      ...(tmuxServerProcessStartedAt ? {
        tmux_server_identity: {
          socket_path: tmuxServerSocket,
          server_pid: process.pid,
          process_started_at: tmuxServerProcessStartedAt,
        },
      } : {}),
      task: 'dispatch',
      worker_count: 0,
      workers: [],
      created_at: '2026-03-06T00:00:00.000Z',
      team_state_root: base,
    }, null, 2));

    const sendResult = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: 'worker-1',
      body: 'Please continue',
    }, cwd);

    expect(sendResult.ok).toBe(true);
    if (!sendResult.ok) return;
    const messageId = (sendResult.data as { message?: { message_id?: string } }).message?.message_id;
    expect(typeof messageId).toBe('string');

    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.message_id).toBe(messageId);
  });

  it.skipIf(!supportsStrictTmuxFixture)('notifies an exactly owned worker pane and commits both replay markers', async () => {
    const configPath = teamStatePath(cwd, teamName, 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    await writeFile(configPath, JSON.stringify({
      ...config,
      leader_pane_id: '%0',
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%9' }],
    }, null, 2));
    mockOwnedTmuxPanes('%0', '%9');

    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: 'worker-1',
      body: 'Continue with the task',
    }, cwd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const outcome = result.data.notification_outcome as { reason?: string; request_id?: string; message_id?: string };
    expect(outcome.reason).toBe('worker_pane_notified');
    const mailbox = JSON.parse(await readFile(
      teamStatePath(cwd, teamName, 'mailbox', 'worker-1.json'),
      'utf8',
    )) as { messages: Array<{ message_id: string; notified_at?: string }> };
    expect(mailbox.messages.find((message) => message.message_id === outcome.message_id)?.notified_at).toEqual(expect.any(String));
    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ request_id: outcome.request_id, message_id: outcome.message_id, status: 'notified' });
    expect(tmuxUtilsMocks.tmuxCmdAsync.mock.calls.some(([args]) =>
      args.some(arg => arg.includes('send-keys')),
    )).toBe(true);
  });

  it.skipIf(!supportsStrictTmuxFixture)('notifies an exactly owned leader pane and commits both replay markers', async () => {
    const configPath = teamStatePath(cwd, teamName, 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    await writeFile(configPath, JSON.stringify({ ...config, leader_pane_id: '%0' }, null, 2));
    mockOwnedTmuxPanes('%0');

    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'worker-1',
      to_worker: 'leader-fixed',
      body: 'Worker progress report',
    }, cwd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const outcome = result.data.notification_outcome as { reason?: string; request_id?: string; message_id?: string };
    expect(outcome.reason).toBe('leader_pane_notified');
    const mailbox = JSON.parse(await readFile(
      teamStatePath(cwd, teamName, 'mailbox', 'leader-fixed.json'),
      'utf8',
    )) as { messages: Array<{ message_id: string; notified_at?: string }> };
    expect(mailbox.messages.find((message) => message.message_id === outcome.message_id)?.notified_at).toEqual(expect.any(String));
    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'leader-fixed' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ request_id: outcome.request_id, message_id: outcome.message_id, status: 'notified' });
  });

  it('leaves a remote worker to its host bridge: the message is notified, not delivered, and no pane is written', async () => {
    const configPath = teamStatePath(cwd, teamName, 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    await writeFile(configPath, JSON.stringify({
      ...config,
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        pane_id: '%9',
        remote: { host: 'build', workspace: '/srv/app', worker_id: 'dispatch-team-worker-1-0123456789abcdef' },
      }],
    }, null, 2));
    mockOwnedTmuxPanes('%9');

    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: 'worker-1',
      body: 'Continue on the remote host',
    }, cwd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const outcome = result.data.notification_outcome as { request_id?: string; message_id?: string };
    expect(outcome).toMatchObject({ ok: true, transport: 'none', reason: 'remote_bridge' });
    const mailbox = JSON.parse(await readFile(
      teamStatePath(cwd, teamName, 'mailbox', 'worker-1.json'),
      'utf8',
    )) as { messages: Array<{ message_id: string; notified_at?: string; delivered_at?: string }> };
    const message = mailbox.messages.find((entry) => entry.message_id === outcome.message_id);
    expect(message?.notified_at).toEqual(expect.any(String));
    expect(message?.delivered_at).toBeUndefined();
    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ request_id: outcome.request_id, message_id: outcome.message_id, status: 'notified' });
    expect(sendKeysCalls()).toEqual([]);
  });

  it.skipIf(!supportsStrictTmuxFixture)('writes only to the local worker pane beside a remote worker in the same team', async () => {
    const configPath = teamStatePath(cwd, teamName, 'config.json');
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    await writeFile(configPath, JSON.stringify({
      ...config,
      worker_count: 2,
      leader_pane_id: '%0',
      workers: [
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%9' },
        {
          name: 'worker-2',
          index: 2,
          role: 'executor',
          assigned_tasks: [],
          pane_id: '%8',
          remote: { host: 'build', workspace: '/srv/app', worker_id: 'dispatch-team-worker-2-0123456789abcdef' },
        },
      ],
    }, null, 2));
    mockOwnedTmuxPanes('%0', '%8', '%9');

    const remote = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: 'worker-2',
      body: 'Remote continue',
    }, cwd);
    expect(remote).toMatchObject({
      ok: true,
      operation: 'send-message',
      data: { notification_outcome: { ok: true, transport: 'none', reason: 'remote_bridge' } },
    });
    expect(sendKeysCalls()).toEqual([]);

    const local = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: 'worker-1',
      body: 'Local continue',
    }, cwd);
    expect(local).toMatchObject({
      ok: true,
      operation: 'send-message',
      data: { notification_outcome: { reason: 'worker_pane_notified' } },
    });
    const writes = sendKeysCalls();
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((args) => args.some((arg) => arg.includes('%9')))).toBe(true);
  });

  it('uses the canonical worker pane when duplicate worker records exist', async () => {
    const configPath = teamStatePath(cwd, teamName, 'config.json');
    await writeFile(configPath, JSON.stringify({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: teamName,
      task: 'dispatch',
      agent_type: 'executor',
      worker_count: 2,
      max_workers: 20,
      tmux_session: 'dispatch-session',
      ...(tmuxServerProcessStartedAt ? {
        tmux_server_identity: {
          socket_path: tmuxServerSocket,
          server_pid: process.pid,
          process_started_at: tmuxServerProcessStartedAt,
        },
      } : {}),
      workers: [
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
        { name: 'worker-1', index: 0, role: 'executor', assigned_tasks: [], pane_id: '%9' },
      ],
      created_at: '2026-03-06T00:00:00.000Z',
      next_task_id: 2,
      leader_pane_id: '%0',
    }, null, 2));

    const result = await executeTeamApiOperation('send-message', {
      team_name: teamName,
      from_worker: 'leader-fixed',
      to_worker: 'worker-1',
      body: 'Continue',
    }, cwd);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const messageId = (result.data as { message?: { message_id?: string } }).message?.message_id;
    expect(typeof messageId).toBe('string');
    const requests = await listDispatchRequests(teamName, cwd, { kind: 'mailbox', to_worker: 'worker-1' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.message_id).toBe(messageId);
    expect(requests[0]?.pane_id).toBe('%9');
    expect(['pending', 'notified']).toContain(requests[0]?.status);
    if (supportsStrictTmuxFixture) {
      expect(tmuxUtilsMocks.tmuxExecAsync).toHaveBeenCalledWith([
        '-S', tmuxServerSocket,
        'list-panes', '-s', '-t', '=dispatch-session:', '-F', '#{pane_id}',
      ]);
    } else {
      expect(tmuxUtilsMocks.tmuxExecAsync).not.toHaveBeenCalled();
    }
    expect(tmuxUtilsMocks.tmuxExecAsync.mock.calls.some(([args]) => args.includes('send-keys'))).toBe(false);
  });

  describe('when the dispatch store refuses writes', () => {
    const corruptStore = '[{"request_id":"half-written",';

    async function corruptDispatchStore(): Promise<string> {
      const storePath = teamStatePath(cwd, teamName, 'dispatch', 'requests.json');
      await mkdir(join(storePath, '..'), { recursive: true });
      await writeFile(storePath, corruptStore, 'utf8');
      return storePath;
    }

    async function mailboxMessageIds(worker: string): Promise<string[]> {
      const mailbox = JSON.parse(await readFile(teamStatePath(cwd, teamName, 'mailbox', `${worker}.json`), 'utf8')) as {
        messages: Array<{ message_id: string }>;
      };
      return mailbox.messages.map((message) => message.message_id);
    }

    it('reports the persisted direct message with a failed notification', async () => {
      const storePath = await corruptDispatchStore();

      const result = await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'leader-fixed',
        to_worker: 'worker-1',
        body: 'Persist me once',
      }, cwd);

      expect(result).toMatchObject({ ok: true, operation: 'send-message' });
      if (!result.ok) return;
      const data = result.data as { message: { message_id: string }; notification_outcome: Record<string, unknown> };
      expect(data.notification_outcome).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^dispatch_enqueue_failed:/),
        message_id: data.message.message_id,
        to_worker: 'worker-1',
      });
      expect(await mailboxMessageIds('worker-1')).toEqual([data.message.message_id]);
      await expect(readFile(storePath, 'utf8')).resolves.toBe(corruptStore);
    });

    it('reports every persisted broadcast message with a failed notification', async () => {
      const configPath = teamStatePath(cwd, teamName, 'config.json');
      const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
      await writeFile(configPath, JSON.stringify({
        ...config,
        worker_count: 2,
        workers: [
          { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
          { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
        ],
      }, null, 2));
      const storePath = await corruptDispatchStore();

      const result = await executeTeamApiOperation('broadcast', {
        team_name: teamName,
        from_worker: 'leader-fixed',
        body: 'Persist me once per worker',
      }, cwd);

      expect(result).toMatchObject({ ok: true, operation: 'broadcast' });
      if (!result.ok) return;
      const data = result.data as {
        messages: Array<{ message_id: string; to_worker: string }>;
        notification_outcomes: Array<Record<string, unknown>>;
      };
      expect(data.messages.map((message) => message.to_worker)).toEqual(['worker-1', 'worker-2']);
      expect(data.notification_outcomes).toEqual(data.messages.map((message) => expect.objectContaining({
        ok: false,
        reason: expect.stringMatching(/^dispatch_enqueue_failed:/),
        message_id: message.message_id,
        to_worker: message.to_worker,
      })));
      for (const message of data.messages) {
        expect(await mailboxMessageIds(message.to_worker)).toEqual([message.message_id]);
      }
      await expect(readFile(storePath, 'utf8')).resolves.toBe(corruptStore);
    });
  });

  describe('message kinds and question answers', () => {
    type StoredMessage = {
      message_id: string;
      from_worker: string;
      body: string;
      kind?: string;
      created_at: string;
      delivered_at?: string;
      answered_at?: string;
    };

    async function storedMessages(worker: string): Promise<StoredMessage[]> {
      const mailbox = JSON.parse(await readFile(teamStatePath(cwd, teamName, 'mailbox', `${worker}.json`), 'utf8')) as {
        messages: StoredMessage[];
      };
      return mailbox.messages;
    }

    async function sendQuestion(body: string): Promise<StoredMessage> {
      const result = await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'worker-1',
        to_worker: 'leader-fixed',
        kind: 'question',
        body,
      }, cwd);
      expect(result).toMatchObject({ ok: true, operation: 'send-message' });
      if (!result.ok) throw new Error('question was not sent');
      return (result.data as { message: StoredMessage }).message;
    }

    async function addSecondWorker(): Promise<void> {
      const configPath = teamStatePath(cwd, teamName, 'config.json');
      const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
      await writeFile(configPath, JSON.stringify({
        ...config,
        worker_count: 2,
        workers: [
          { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
          { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
        ],
      }, null, 2));
    }

    it('stores the message kind on disk and returns it from mailbox-list', async () => {
      const question = await sendQuestion('Which branch should I use?');
      await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'worker-1',
        to_worker: 'leader-fixed',
        body: 'ACK: worker-1 initialized',
      }, cwd);

      const stored = await storedMessages('leader-fixed');
      expect(stored.find((message) => message.message_id === question.message_id)?.kind).toBe('question');
      expect(stored.find((message) => message.body === 'ACK: worker-1 initialized')).not.toHaveProperty('kind');

      const listed = await executeTeamApiOperation('mailbox-list', { team_name: teamName, worker: 'leader-fixed' }, cwd);
      expect(listed).toMatchObject({ ok: true, operation: 'mailbox-list' });
      if (!listed.ok) return;
      const messages = (listed.data as { messages: StoredMessage[] }).messages;
      expect(messages.find((message) => message.message_id === question.message_id)?.kind).toBe('question');
    });

    it('rejects an unknown kind before anything is written', async () => {
      const result = await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'worker-1',
        to_worker: 'leader-fixed',
        kind: 'x',
        body: 'Odd kind',
      }, cwd);

      expect(result).toEqual({
        ok: false,
        operation: 'send-message',
        error: { code: 'invalid_input', message: 'kind must be one of: ack, report, question' },
      });
      expect(existsSync(teamStatePath(cwd, teamName, 'mailbox', 'leader-fixed.json'))).toBe(false);
    });

    it('keeps a delivered question open until the leader answers it', async () => {
      const question = await sendQuestion('Which branch?');
      const delivered = await executeTeamApiOperation('mailbox-mark-delivered', {
        team_name: teamName,
        worker: 'leader-fixed',
        message_id: question.message_id,
      }, cwd);
      expect(delivered).toMatchObject({ ok: true, data: { updated: true } });

      const stored = (await storedMessages('leader-fixed')).find((message) => message.message_id === question.message_id);
      expect(typeof stored?.delivered_at).toBe('string');
      expect(stored?.answered_at).toBeUndefined();
    });

    it('does not answer a question when the leader broadcasts', async () => {
      const question = await sendQuestion('Which branch?');
      const broadcast = await executeTeamApiOperation('broadcast', {
        team_name: teamName,
        from_worker: 'leader-fixed',
        body: 'Stand by',
      }, cwd);
      expect(broadcast).toMatchObject({ ok: true, operation: 'broadcast' });

      const stored = (await storedMessages('leader-fixed')).find((message) => message.message_id === question.message_id);
      expect(stored?.answered_at).toBeUndefined();
    });

    it('answers the asking helper question when the leader sends it a message', async () => {
      const question = await sendQuestion('Which branch?');
      const reply = await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'leader-fixed',
        to_worker: 'worker-1',
        body: 'Use main',
      }, cwd);
      expect(reply).toMatchObject({ ok: true, operation: 'send-message' });
      if (!reply.ok) return;
      const replyMessage = (reply.data as { message: StoredMessage }).message;

      const stored = (await storedMessages('leader-fixed')).find((message) => message.message_id === question.message_id);
      expect(stored?.answered_at).toBe(replyMessage.created_at);
    });

    async function sendReport(body: string): Promise<StoredMessage> {
      const result = await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'worker-1',
        to_worker: 'leader-fixed',
        body,
      }, cwd);
      expect(result).toMatchObject({ ok: true, operation: 'send-message' });
      if (!result.ok) throw new Error('report was not sent');
      return (result.data as { message: StoredMessage }).message;
    }

    type LeaderListing = { count: number; messages: StoredMessage[]; next?: string };

    async function listLeader(args: Record<string, unknown> = {}): Promise<LeaderListing> {
      const result = await executeTeamApiOperation('mailbox-list', { team_name: teamName, worker: 'leader-fixed', ...args }, cwd);
      expect(result).toMatchObject({ ok: true, operation: 'mailbox-list' });
      if (!result.ok) throw new Error('mailbox-list failed');
      return result.data as LeaderListing;
    }

    async function markLeaderDelivered(messageId: string): Promise<void> {
      const result = await executeTeamApiOperation('mailbox-mark-delivered', {
        team_name: teamName,
        worker: 'leader-fixed',
        message_id: messageId,
      }, cwd);
      expect(result).toMatchObject({ ok: true, data: { updated: true } });
    }

    const messageIds = (messages: StoredMessage[]): string[] => messages.map((message) => message.message_id);
    const markSentence = `Mark each report you have handled: ${leaderMarkDeliveredCommand(teamName, '<message_id>')}`;
    const answerSentence = `Answer each open question. Reading or marking it does not close it:\n${leaderAnswerCommand(teamName, '<worker>')}`;

    it('lists a read question until the leader answers it, and leaves out a read report', async () => {
      const question = await sendQuestion('Which branch?');
      const report = await sendReport('Tests pass');
      await markLeaderDelivered(question.message_id);
      await markLeaderDelivered(report.message_id);

      const unread = await listLeader({ include_delivered: false });
      expect(messageIds(unread.messages)).toEqual([question.message_id]);
      expect(unread.messages[0]?.delivered_at).toEqual(expect.any(String));
      expect(unread.next).toBe(answerSentence);
      expect(messageIds((await listLeader()).messages)).toEqual([question.message_id, report.message_id]);

      await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'leader-fixed',
        to_worker: 'worker-1',
        body: 'Use main',
      }, cwd);
      const answered = await listLeader({ include_delivered: false });
      expect(answered.messages).toEqual([]);
      expect(answered).not.toHaveProperty('next');
    });

    it('keeps the mailbox order of the open questions and the unread reports', async () => {
      const first = await sendReport('First report');
      const question = await sendQuestion('Which branch?');
      const read = await sendReport('Already read');
      await markLeaderDelivered(read.message_id);
      const second = await sendQuestion('Keep the cache?');
      await markLeaderDelivered(question.message_id);

      const unread = await listLeader({ include_delivered: false });
      expect(messageIds(unread.messages)).toEqual([first.message_id, question.message_id, second.message_id]);
    });

    it('gives data.next for an unread report and an open question, and none for an ACK alone or a worker mailbox', async () => {
      await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'worker-1',
        to_worker: 'leader-fixed',
        body: 'ACK: worker-1 initialized',
      }, cwd);
      expect(await listLeader({ include_delivered: false })).not.toHaveProperty('next');

      await sendQuestion('Which branch?');
      expect((await listLeader({ include_delivered: false })).next).toBe(answerSentence);

      await sendReport('Tests pass');
      const next = (await listLeader({ include_delivered: false })).next;
      expect(next).toBe([markSentence, answerSentence].join('\n'));
      // The here-document closes on its own line: nothing follows the OMC_TEXT line, so a copied command runs as written.
      expect(next?.split('\n').at(-1)).toBe('OMC_TEXT');

      await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'leader-fixed',
        to_worker: 'worker-1',
        body: 'Ping',
      }, cwd);
      const helper = await executeTeamApiOperation('mailbox-list', { team_name: teamName, worker: 'worker-1' }, cwd);
      expect(helper).toMatchObject({ ok: true, operation: 'mailbox-list' });
      if (!helper.ok) throw new Error('worker mailbox-list failed');
      expect(helper.data).not.toHaveProperty('next');
    });

    async function seedInProgressTask(leasedUntil: Date): Promise<void> {
      await writeFile(teamStatePath(cwd, teamName, 'tasks', 'task-1.json'), JSON.stringify({
        id: '1',
        subject: 'Long task',
        description: 'waits for the leader',
        status: 'in_progress',
        owner: 'worker-1',
        claim: { owner: 'worker-1', token: 'token-1', leased_until: leasedUntil.toISOString() },
        created_at: '2026-03-06T00:00:00.000Z',
        version: 1,
      }, null, 2));
    }

    async function leasedUntilOf(): Promise<number> {
      const task = JSON.parse(await readFile(teamStatePath(cwd, teamName, 'tasks', 'task-1.json'), 'utf8')) as {
        claim: { leased_until: string };
      };
      return Date.parse(task.claim.leased_until);
    }

    it('gives the worker claim the question lease of 24 hours when it sends a question', async () => {
      const before = Date.now();
      await seedInProgressTask(new Date(before + 15 * 60 * 1000));

      await sendQuestion('Which branch?');

      expect(await leasedUntilOf()).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000);
    });

    it('leaves the claim deadline unchanged when the worker sends a report', async () => {
      const leasedUntil = new Date(Date.now() + 15 * 60 * 1000);
      await seedInProgressTask(leasedUntil);

      await sendReport('Tests pass');

      expect(await leasedUntilOf()).toBe(leasedUntil.getTime());
    });

    it('leaves the question open when the leader answers another helper', async () => {
      await addSecondWorker();
      const question = await sendQuestion('Which branch?');
      const reply = await executeTeamApiOperation('send-message', {
        team_name: teamName,
        from_worker: 'leader-fixed',
        to_worker: 'worker-2',
        body: 'Use main',
      }, cwd);
      expect(reply).toMatchObject({ ok: true, operation: 'send-message' });

      const stored = (await storedMessages('leader-fixed')).find((message) => message.message_id === question.message_id);
      expect(stored?.answered_at).toBeUndefined();
    });
  });
});
