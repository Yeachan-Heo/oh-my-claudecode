import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const environmentIsolation = await vi.hoisted(async () => {
  const [{ mkdtempSync: makeTempDir, realpathSync: realPath }, { join: pathJoin }, { tmpdir: osTmpdir }] = await Promise.all([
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
  const root = realPath.native(makeTempDir(pathJoin(osTmpdir(), 'omc-send-message-id-import-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = root;
  process.env.OMC_STATE_DIR = pathJoin(root, 'state');
  return { previous, root };
});

import { clearWorktreeCache, getOmcRoot } from '../../lib/worktree-paths.js';
import { readTeamEventsByType } from '../events.js';
import { listDispatchRequests } from '../dispatch-queue.js';
import { queueDirectMailboxMessage } from '../mcp-comm.js';
import type { DispatchOutcome, MailboxSender } from '../mcp-comm.js';
import { teamSendMessage } from '../team-ops.js';

const teamName = 'send-id-team';
const MESSAGE_ID = '0b9c2f4e-5d7a-4c1b-8e2f-6a3d9b1c7e50';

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

function teamRoot(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'team', teamName);
}

// Each test gets its own git repository: state of a non-git directory is shared by every test of this file.
async function createRepo(prefix: string): Promise<string> {
  const cwd = realpathSync.native(await mkdtemp(join(tmpdir(), prefix)));
  execFileSync('git', ['init', '-q'], { cwd, stdio: 'pipe' });
  clearWorktreeCache();
  return cwd;
}

async function writeTeamConfig(cwd: string): Promise<void> {
  await mkdir(teamRoot(cwd), { recursive: true });
  await writeFile(join(teamRoot(cwd), 'config.json'), JSON.stringify({
    name: teamName,
    task: 'send message id',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 2,
    max_workers: 20,
    workers: [
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
      { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
    ],
    created_at: '2026-09-10T00:00:00.000Z',
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    lifecycle_state: 'active',
  }, null, 2), 'utf8');
}

async function readMailboxMessages(cwd: string, worker: string): Promise<Array<{ message_id: string; body: string }>> {
  const path = join(teamRoot(cwd), 'mailbox', `${worker}.json`);
  if (!existsSync(path)) return [];
  const mailbox = JSON.parse(await readFile(path, 'utf8')) as { messages: Array<{ message_id: string; body: string }> };
  return mailbox.messages;
}

describe('teamSendMessage with a message id', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await createRepo('omc-send-message-id-');
    await writeTeamConfig(cwd);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    clearWorktreeCache();
  });

  it('keeps one message and one event when the same id is sent twice', async () => {
    const first = await teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', cwd, { messageId: MESSAGE_ID });
    const second = await teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', cwd, { messageId: MESSAGE_ID });

    expect(first.message_id).toBe(MESSAGE_ID);
    expect(second).toEqual(first);
    expect(await readMailboxMessages(cwd, 'worker-1')).toHaveLength(1);
    expect(await readTeamEventsByType(teamName, 'message_received', cwd)).toHaveLength(1);
  });

  it('refuses a different body under the same id and leaves the mailbox unchanged', async () => {
    await teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', cwd, { messageId: MESSAGE_ID });

    await expect(teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Other', cwd, { messageId: MESSAGE_ID }))
      .rejects.toThrow('message_id_conflict');
    expect(await readMailboxMessages(cwd, 'worker-1')).toHaveLength(1);
    expect(await readTeamEventsByType(teamName, 'message_received', cwd)).toHaveLength(1);
  });

  it('refuses a different kind under the same id', async () => {
    await teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', cwd, { messageId: MESSAGE_ID, kind: 'report' });

    await expect(teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', cwd, { messageId: MESSAGE_ID, kind: 'question' }))
      .rejects.toThrow('message_id_conflict');
    expect(await readMailboxMessages(cwd, 'worker-1')).toHaveLength(1);
  });

  it('refuses a message id that is not a UUID and writes nothing', async () => {
    await expect(teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', cwd, { messageId: 'not-a-uuid' }))
      .rejects.toThrow('invalid_message_id');
    expect(existsSync(join(teamRoot(cwd), 'mailbox', 'worker-1.json'))).toBe(false);
    expect(await readTeamEventsByType(teamName, 'message_received', cwd)).toHaveLength(0);
  });

  it('appends a new message for each send without an id, as before', async () => {
    await teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', cwd);
    await teamSendMessage(teamName, 'leader-fixed', 'worker-1', 'Ping', cwd);

    const messages = await readMailboxMessages(cwd, 'worker-1');
    expect(messages).toHaveLength(2);
    expect(messages[0]!.message_id).not.toBe(messages[1]!.message_id);
    expect(await readTeamEventsByType(teamName, 'message_received', cwd)).toHaveLength(2);
  });
});

describe('queueDirectMailboxMessage with a message id', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await createRepo('omc-send-message-id-queue-');
    await writeTeamConfig(cwd);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
    clearWorktreeCache();
  });

  it('queues and notifies a repeated message id once', async () => {
    const notify = vi.fn(async (): Promise<DispatchOutcome> => ({
      ok: true,
      transport: 'tmux_send_keys',
      reason: 'worker_pane_notified',
    }));
    const deps: MailboxSender = {
      sendDirectMessage: (resolvedTeam, fromWorker, toWorker, body, resolvedCwd, options) =>
        teamSendMessage(resolvedTeam, fromWorker, toWorker, body, resolvedCwd, options),
      broadcastMessage: async () => [],
      markMessageNotified: async () => true,
    };
    const params = {
      teamName,
      fromWorker: 'leader-fixed',
      toWorker: 'worker-1',
      body: 'Ping',
      triggerMessage: 'Read your mailbox.',
      cwd,
      messageId: MESSAGE_ID,
      notify,
      deps,
    };

    const first = await queueDirectMailboxMessage(params);
    const second = await queueDirectMailboxMessage(params);

    expect(first).toMatchObject({ ok: true, message_id: MESSAGE_ID });
    expect(second).toMatchObject({
      ok: false,
      reason: 'duplicate_dispatch_request',
      message_id: MESSAGE_ID,
      request_id: first.request_id,
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await listDispatchRequests(teamName, cwd)).toHaveLength(1);
    expect(await readMailboxMessages(cwd, 'worker-1')).toHaveLength(1);
    expect(await readTeamEventsByType(teamName, 'message_received', cwd)).toHaveLength(1);
  });
});
