import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { WorkerInfo } from '../types.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { WorkerConversation } from '../worker-conversation.js';

const tmuxUtilsMocks = vi.hoisted(() => ({
  tmuxExecAsync: vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })),
  tmuxCmdAsync: vi.fn(async (_args: string[]) => ({ stdout: '', stderr: '' })),
}));

vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../cli/tmux-utils.js')>(),
  tmuxExecAsync: tmuxUtilsMocks.tmuxExecAsync,
  tmuxCmdAsync: tmuxUtilsMocks.tmuxCmdAsync,
}));

import { executeTeamApiOperation, withLaunchMarker } from '../api-interop.js';
import { listDispatchRequests } from '../dispatch-queue.js';

const TEAM = 'marker-team';
const CODEX_ATTEMPT = '0123456789abcdef';
const MARKER = '[launch:0123456789ab]';
const RECORD_FILE = 'provider-session.json';

const codexWorker: WorkerInfo = {
  name: 'worker-1',
  index: 1,
  role: 'executor',
  worker_cli: 'codex',
  assigned_tasks: [],
  launch_attempt_id: CODEX_ATTEMPT,
};

const claudeWorker: WorkerInfo = {
  name: 'worker-2',
  index: 2,
  role: 'executor',
  worker_cli: 'claude',
  assigned_tasks: [],
  launch_attempt_id: 'claude-attempt-1',
};

function conversation(attemptId: string | null): WorkerConversation {
  return {
    schema_version: 1,
    provider: 'codex',
    session_id: 'codex-session-1',
    transcript_path: null,
    cwd: '/work',
    launch_attempt_id: attemptId,
    host_pid: null,
    source: 'rollout',
    recorded_at: '2026-12-31T04:00:00.000Z',
  };
}

describe('withLaunchMarker', () => {
  it('appends the marker for a Codex worker with no recorded conversation', () => {
    expect(withLaunchMarker('Read inbox', codexWorker, null)).toBe(`Read inbox ${MARKER}`);
  });

  it('appends the marker when the recorded conversation belongs to another launch attempt', () => {
    expect(withLaunchMarker('Read inbox', codexWorker, conversation('older-attempt'))).toBe(`Read inbox ${MARKER}`);
  });

  it('leaves the trigger as it is when the recorded conversation belongs to the current launch attempt', () => {
    expect(withLaunchMarker('Read inbox', codexWorker, conversation(CODEX_ATTEMPT))).toBe('Read inbox');
  });

  it('never marks a Claude worker', () => {
    expect(withLaunchMarker('Read inbox', claudeWorker, null)).toBe('Read inbox');
  });

  it('leaves a Codex worker without a launch attempt as it is', () => {
    expect(withLaunchMarker('Read inbox', { ...codexWorker, launch_attempt_id: undefined }, null)).toBe('Read inbox');
  });

  it('keeps a trigger whose text with the marker would reach 200 characters', () => {
    // The marker is 22 characters: a space, `[launch:`, 12 characters of the attempt, `]`.
    const justUnder = 'x'.repeat(177);
    expect(withLaunchMarker(justUnder, codexWorker, null)).toBe(`${justUnder} ${MARKER}`);
    expect(withLaunchMarker(justUnder, codexWorker, null).length).toBe(199);

    const reaching = 'x'.repeat(178);
    expect(withLaunchMarker(reaching, codexWorker, null)).toBe(reaching);
  });
});

// Outside a git repository the team state lives under HOME/.omc, so each test gets its own HOME.
function isolateFixtureRoot(root: string): () => void {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;

  return () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousOmcStateDir;
  };
}

describe('launch marker on mailbox triggers', () => {
  let cwd: string;
  let restoreFixtureEnv: (() => void) | undefined;

  beforeEach(async () => {
    tmuxUtilsMocks.tmuxExecAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    tmuxUtilsMocks.tmuxCmdAsync.mockReset().mockResolvedValue({ stdout: '', stderr: '' });
    cwd = await mkdtemp(join(tmpdir(), 'omc-api-interop-launch-marker-'));
    restoreFixtureEnv = isolateFixtureRoot(cwd);
  });

  afterEach(async () => {
    restoreFixtureEnv?.();
    restoreFixtureEnv = undefined;
    await rm(cwd, { recursive: true, force: true });
  });

  async function writeTeam(workers: WorkerInfo[]): Promise<void> {
    const root = absPath(cwd, TeamPaths.root(TEAM));
    for (const dir of ['tasks', 'mailbox', 'events']) await mkdir(join(root, dir), { recursive: true });
    await writeFile(absPath(cwd, TeamPaths.config(TEAM)), JSON.stringify({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: TEAM,
      task: 'launch marker',
      agent_type: 'executor',
      worker_count: workers.length,
      max_workers: 20,
      tmux_session: 'marker-session',
      workers,
      created_at: '2026-03-06T00:00:00.000Z',
      next_task_id: 1,
    }, null, 2));
  }

  function workerDir(worker: string): string {
    return absPath(cwd, TeamPaths.workerDir(TEAM, worker));
  }

  /** Records the Codex conversation of the current attempt, as the worker's hook or the rollout match does. */
  async function recordCodexConversation(): Promise<void> {
    await mkdir(workerDir('worker-1'), { recursive: true });
    await writeFile(join(workerDir('worker-1'), RECORD_FILE), JSON.stringify(conversation(CODEX_ATTEMPT)));
  }

  async function triggerFor(worker: string, messageId: string): Promise<string> {
    const requests = await listDispatchRequests(TEAM, cwd, { kind: 'mailbox', to_worker: worker });
    const request = requests.find((entry) => entry.message_id === messageId);
    if (!request) throw new Error(`no mailbox dispatch request for ${messageId}`);
    return request.trigger_message;
  }

  async function sendTo(worker: string, body: string): Promise<string> {
    const result = await executeTeamApiOperation('send-message', {
      team_name: TEAM,
      from_worker: 'leader-fixed',
      to_worker: worker,
      body,
    }, cwd);
    expect(result).toMatchObject({ ok: true, operation: 'send-message' });
    if (!result.ok) throw new Error('send-message failed');
    return (result.data as { message: { message_id: string } }).message.message_id;
  }

  it('ends the first message to a Codex worker with the launch marker', async () => {
    await writeTeam([codexWorker]);

    const trigger = await triggerFor('worker-1', await sendTo('worker-1', 'first'));

    expect(trigger.endsWith(` ${MARKER}`)).toBe(true);
  });

  it('stops marking the messages once the conversation of the attempt is recorded', async () => {
    await writeTeam([codexWorker]);
    const first = await triggerFor('worker-1', await sendTo('worker-1', 'first'));

    await recordCodexConversation();
    const second = await triggerFor('worker-1', await sendTo('worker-1', 'second'));

    expect(second).not.toContain('[launch:');
    expect(first).toBe(`${second} ${MARKER}`);
  });

  it('still sends with the marker when the recorded conversation cannot be read', async () => {
    await writeTeam([codexWorker]);
    // A directory where the record file belongs: reading it fails, which counts as no recorded conversation.
    await mkdir(join(workerDir('worker-1'), RECORD_FILE), { recursive: true });

    const trigger = await triggerFor('worker-1', await sendTo('worker-1', 'after unreadable record'));

    expect(trigger.endsWith(` ${MARKER}`)).toBe(true);
  });

  it('never marks the trigger of a Claude worker', async () => {
    await writeTeam([claudeWorker]);

    const trigger = await triggerFor('worker-2', await sendTo('worker-2', 'hello'));

    expect(trigger).not.toContain('[launch:');
  });

  it('marks the Codex recipient of a broadcast and leaves the Claude recipient unmarked', async () => {
    await writeTeam([codexWorker, claudeWorker]);

    const result = await executeTeamApiOperation('broadcast', {
      team_name: TEAM,
      from_worker: 'leader-fixed',
      body: 'to everyone',
    }, cwd);

    expect(result).toMatchObject({ ok: true, operation: 'broadcast' });
    if (!result.ok) return;
    const messages = (result.data as { messages: Array<{ message_id: string; to_worker: string }> }).messages;
    expect(messages.map((message) => message.to_worker)).toEqual(['worker-1', 'worker-2']);

    const codexTrigger = await triggerFor('worker-1', messages[0]!.message_id);
    const claudeTrigger = await triggerFor('worker-2', messages[1]!.message_id);
    expect(codexTrigger.endsWith(` ${MARKER}`)).toBe(true);
    expect(claudeTrigger).not.toContain('[launch:');
  });
});
