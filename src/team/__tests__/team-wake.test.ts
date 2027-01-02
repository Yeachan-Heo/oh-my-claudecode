import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTeamEventsByType } from '../events.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { readWakeReport, wakeReportPath, wakeTeam } from '../team-wake.js';
import { setRuntimeOwnerRecoveryClient, type RuntimeOwnerRecoveryClient } from '../runtime-v2.js';
import type { RecoverDeadWorkerV2Error, RecoverDeadWorkerV2Result, TeamConfig, WorkerInfo, WorkerParked } from '../types.js';

const state = vi.hoisted(() => ({
  /** Tasks the task list reports. */
  tasks: [] as Array<{ id: string; subject: string; owner?: string; status: string; version?: number }>,
  /** Checkpoint the selector reports for a task; undefined when there is none. */
  checkpoint: undefined as { resume_payload: unknown; updated_at: string } | undefined,
  /** The helper whose checkpoint step throws before its recovery is asked. */
  failCheckpointsFor: undefined as string | undefined,
  /**
   * A recovery request still waiting for its owner. With afterAttempt it appears only once its helper has been asked; with
   * endsOnAttempt it is answered by the first ask of its helper and is gone afterwards.
   */
  pending: null as null | { workerName: string; requestId: string; resumeConversation: boolean; afterAttempt: boolean; endsOnAttempt?: boolean },
}));

vi.mock('../runtime-checkpoint.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-checkpoint.js')>()),
  ensureRuntimeCheckpoints: vi.fn(async (_teamName: string, workerName: string) => {
    if (state.failCheckpointsFor === workerName) throw new Error('checkpoint_unreadable');
    return [];
  }),
}));

vi.mock('../runtime-owner-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-owner-client.js')>()),
  findPendingRecovery: vi.fn((_cwd: string, _teamName: string, workerName: string) => {
    const pending = state.pending;
    if (!pending || pending.workerName !== workerName) return null;
    const asked = calls.some((call) => call.workerName === workerName);
    if (pending.afterAttempt && !asked) return null;
    if (pending.endsOnAttempt && asked) return null;
    return { requestId: pending.requestId, resumeConversation: pending.resumeConversation };
  }),
}));

vi.mock('../task-recovery-checkpoint.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../task-recovery-checkpoint.js')>()),
  selectTaskRecoveryCheckpoint: vi.fn(async () =>
    state.checkpoint ? { ok: true, checkpoint: state.checkpoint, path: '/checkpoint.json' } : { ok: false, error: 'missing' }),
}));

vi.mock('../team-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-ops.js')>()),
  teamListTasks: vi.fn(async () => state.tasks),
}));

vi.mock('../cli-detection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cli-detection.js')>()),
  resolvePreflightBinaryPath: vi.fn(() => ({ path: '/usr/bin/claude' })),
}));

vi.mock('../start-preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../start-preflight.js')>();
  return {
    ...actual,
    // One stand-in requirement: a helper's check fails unless the variable is in the environment it is checked with.
    localFindings: vi.fn((_input: unknown, host: { env?: NodeJS.ProcessEnv } = {}) =>
      host.env?.REQUIRED_TEST_VAR === undefined
        ? [{ level: 'problem' as const, code: 'env_missing', message: 'REQUIRED_TEST_VAR is not set', fix: 'set it in the launch environment' }]
        : []),
  };
});

const teamName = 'wake-team';
const INSTANCE = '33333333-3333-4333-8333-333333333333';
const NOW = '2026-12-31T06:00:00.000Z';
const DEAD_PID = 999_999;
const DEAD_OWNER = { pid: DEAD_PID, process_started_at: 'linux:1' };
const TIMEOUT_MS = 300_000;

let cwd: string;
let previousHome: string | undefined;
let previousSession: string | undefined;
let previousPreflight: string | undefined;

/** Recovery calls the fake client received, in order. */
const calls: Array<{ workerName: string; requestId: string; resumeConversation?: boolean; timeoutMs?: number; callerEnvironment?: true }> = [];
let inFlight = 0;
let maxInFlight = 0;
/** Answers one recovery call; the default is a clean return. */
let answer: (input: Parameters<RuntimeOwnerRecoveryClient['requestRuntimeOwnerRecovery']>[0]) => Promise<RecoverDeadWorkerV2Result>;

const fakeClient: RuntimeOwnerRecoveryClient = {
  requestRuntimeOwnerRecovery: async (input) => {
    calls.push({
      workerName: input.workerName,
      requestId: input.requestId,
      resumeConversation: input.resumeConversation,
      timeoutMs: input.timeoutMs,
      callerEnvironment: input.callerEnvironment,
    });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await answer(input);
    } finally {
      inFlight--;
    }
  },
};

function back(
  input: { requestId: string; workerName: string; teamName: string },
  conversation: 'resumed' | 'fresh' = 'resumed',
): RecoverDeadWorkerV2Result {
  return {
    outcome: 'recovered', committed: true, oldPaneId: '%old', newPaneId: '%new', requeuedTaskIds: [], continuationSequenceByTask: {},
    stateRevision: 2, activation: 'active', manifestSync: 'synced', servicesSync: 'synced', warnings: [],
    requestId: input.requestId, recoveryId: 'rec-1', teamName: input.teamName, workerName: input.workerName, updatedAt: NOW, conversation,
  };
}

function failed(
  input: { requestId: string; workerName: string; teamName: string },
  error: RecoverDeadWorkerV2Error,
  extra: { conversation?: 'resumed' | 'fresh'; message?: string } = {},
): RecoverDeadWorkerV2Result {
  return {
    outcome: 'failed', committed: false, error, requestId: input.requestId, recoveryId: 'rec-1', teamName: input.teamName,
    workerName: input.workerName, updatedAt: NOW, ...extra,
  };
}

const configPath = (): string => absPath(cwd, TeamPaths.config(teamName));

function worker(name: string, index: number, fields: Partial<WorkerInfo> = {}): WorkerInfo {
  return { name, index, role: 'executor', assigned_tasks: [], worker_cli: 'claude', ...fields };
}

function parked(fields: Partial<WorkerParked> = {}): WorkerParked {
  return {
    pane_id: '%9', reason: 'sleep', interrupted: false, parked_at: NOW,
    conversation: { provider: 'claude', session_id: 's-1', transcript_path: null }, ...fields,
  };
}

function baseConfig(workers: WorkerInfo[], overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: teamName,
    instance_id: INSTANCE,
    lifecycle_state: 'active',
    task: 'wake test',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: workers.length,
    max_workers: 20,
    workers,
    created_at: NOW,
    tmux_session: `${teamName}:0`,
    leader_session_id: 'session-1',
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    sleep: { phase: 'asleep', reason: 'user', owner: DEAD_OWNER, requested_at: NOW, updated_at: NOW },
    ...overrides,
  };
}

function writeConfig(config: TeamConfig): void {
  mkdirSync(join(configPath(), '..'), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config));
}

function readConfigFile(): TeamConfig {
  return JSON.parse(readFileSync(configPath(), 'utf8')) as TeamConfig;
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'team-wake-'));
  previousHome = process.env.HOME;
  previousSession = process.env.CLAUDE_CODE_SESSION_ID;
  previousPreflight = process.env.OMC_TEAM_PREFLIGHT;
  process.env.HOME = cwd;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.OMC_TEAM_PREFLIGHT;
  vi.clearAllMocks();
  calls.length = 0;
  inFlight = 0;
  maxInFlight = 0;
  answer = async (input) => back(input);
  state.tasks = [];
  state.checkpoint = undefined;
  state.failCheckpointsFor = undefined;
  state.pending = null;
  setRuntimeOwnerRecoveryClient(fakeClient);
});

afterEach(() => {
  setRuntimeOwnerRecoveryClient(undefined);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
  else process.env.CLAUDE_CODE_SESSION_ID = previousSession;
  if (previousPreflight === undefined) delete process.env.OMC_TEAM_PREFLIGHT;
  else process.env.OMC_TEAM_PREFLIGHT = previousPreflight;
  rmSync(cwd, { recursive: true, force: true });
});

describe('wakeTeam', () => {
  it('returns the helpers one at a time: the interrupted one first, then by index, never two at once', async () => {
    writeConfig(baseConfig([
      worker('worker-1', 1, { parked: parked() }),
      worker('worker-2', 2, { parked: parked() }),
      worker('worker-3', 3, { parked: parked({ interrupted: true }) }),
    ]));

    const result = await wakeTeam(teamName, cwd);

    expect(result.code).toBe(0);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-3', 'worker-1', 'worker-2']);
    expect(maxInFlight).toBe(1);
    expect(calls.every((call) => call.timeoutMs === TIMEOUT_MS && call.resumeConversation === true)).toBe(true);
    expect(readConfigFile().sleep).toBeUndefined();
  });

  it('offers the environment of this process to every return, so the owner can serve the launch variables a helper lacks', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })]));

    const result = await wakeTeam(teamName, cwd);

    expect(result.code).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.callerEnvironment === true)).toBe(true);
  });

  it('reports a launch variable the runtime names as missing, even when this process has it', async () => {
    process.env.WAKE_TEST_CALLER_VAR = 'held-here';
    try {
      writeConfig(baseConfig([worker('worker-1', 1, { parked: parked(), launch_env_missing_names: ['WAKE_TEST_CALLER_VAR'] })]));
      answer = async (input) => ({ ...back(input), missing_env_names: ['WAKE_TEST_CALLER_VAR'] });

      const result = await wakeTeam(teamName, cwd);

      expect(result.report?.workers[0]).toMatchObject({
        name: 'worker-1',
        outcome: 'resumed',
        missing_env: ['WAKE_TEST_CALLER_VAR'],
        missing_env_checked: true,
      });
      expect(JSON.stringify(result.report)).not.toContain('held-here');
    } finally {
      delete process.env.WAKE_TEST_CALLER_VAR;
    }
  });

  it('reports the launch variables a failed return names, and not the ones this process lacks', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked(), launch_env_missing_names: ['WAKE_TEST_ABSENT_VAR'] })]));
    answer = async (input) => ({ ...failed(input, 'launch_descriptor_unresolvable'), missing_env_names: ['WAKE_TEST_OWNER_VAR'] });

    const result = await wakeTeam(teamName, cwd);

    expect(result.report?.workers[0]).toMatchObject({ outcome: 'not_returned', missing_env: ['WAKE_TEST_OWNER_VAR'] });
  });

  it('records a helper that came back as resumed when the configuration cannot be read after its return', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    answer = async (input) => {
      rmSync(configPath(), { force: true });
      return back(input);
    };

    const result = await wakeTeam(teamName, cwd);

    expect(result.report?.workers[0]).toMatchObject({ name: 'worker-1', outcome: 'resumed', missing_env: [] });
    expect(result.report?.workers[0]).not.toHaveProperty('missing_env_checked');
  });

  it('keeps the launch variables this process lacks as candidates when the runtime reports no list, unchecked', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked(), launch_env_missing_names: ['WAKE_TEST_ABSENT_VAR'] })]));

    const result = await wakeTeam(teamName, cwd);

    expect(result.report?.workers[0]).toMatchObject({ outcome: 'resumed', missing_env: ['WAKE_TEST_ABSENT_VAR'] });
    expect(result.report?.workers[0]).not.toHaveProperty('missing_env_checked');
  });

  it('keeps a launch variable this process holds as a candidate when a returned helper reports no list, unchecked', async () => {
    process.env.WAKE_TEST_HELD_VAR = 'held-here';
    try {
      writeConfig(baseConfig([worker('worker-1', 1, { parked: parked(), launch_env_missing_names: ['WAKE_TEST_HELD_VAR'] })]));

      const result = await wakeTeam(teamName, cwd);

      expect(result.report?.workers[0]).toMatchObject({ outcome: 'resumed', missing_env: ['WAKE_TEST_HELD_VAR'] });
      expect(result.report?.workers[0]).not.toHaveProperty('missing_env_checked');
      expect(JSON.stringify(result.report)).not.toContain('held-here');
    } finally {
      delete process.env.WAKE_TEST_HELD_VAR;
    }
  });

  it('replaces the candidates with an empty list when the runtime reports that no launch variable is missing, and marks it checked', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked(), launch_env_missing_names: ['WAKE_TEST_ABSENT_VAR'] })]));
    answer = async (input) => ({ ...back(input), missing_env_names: [] });

    const result = await wakeTeam(teamName, cwd);

    expect(result.report?.workers[0]).toMatchObject({ outcome: 'resumed', missing_env: [], missing_env_checked: true });
  });

  it('retries once without the conversation after a resumed start that did not come up, with a new request ID', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    answer = async (input) => (input.resumeConversation
      ? failed(input, 'worker_startup_not_ready', { conversation: 'resumed' })
      : back(input, 'fresh'));

    const result = await wakeTeam(teamName, cwd);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.requestId).not.toBe(calls[1]!.requestId);
    expect(calls[0]!.resumeConversation).toBe(true);
    expect(calls[1]!.resumeConversation).toBeUndefined();
    expect(calls[1]!.timeoutMs).toBe(TIMEOUT_MS);
    expect(result.code).toBe(0);
    expect(result.report?.workers[0]).toMatchObject({ name: 'worker-1', outcome: 'fresh', reason: 'conversation_resume_failed' });
  });

  it('replaces the candidates with an empty list when the second attempt reports that no launch variable is missing, and marks it checked', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked(), launch_env_missing_names: ['WAKE_TEST_ABSENT_VAR'] })]));
    answer = async (input) => (input.resumeConversation
      ? failed(input, 'worker_startup_not_ready', { conversation: 'resumed' })
      : { ...back(input, 'fresh'), missing_env_names: [] });

    const result = await wakeTeam(teamName, cwd);

    expect(calls).toHaveLength(2);
    expect(result.report?.workers[0]).toMatchObject({
      outcome: 'fresh',
      reason: 'conversation_resume_failed',
      missing_env: [],
      missing_env_checked: true,
    });
  });

  it.each([
    ['launch_descriptor_unresolvable', undefined],
    ['worker_startup_not_ready', 'worker_startup_not_ready:provider_exited:1'],
  ])('makes one attempt when the failure is %s (message %s)', async (error, message) => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    answer = async (input) => failed(input, error as RecoverDeadWorkerV2Error, { conversation: 'resumed', message });

    const result = await wakeTeam(teamName, cwd);

    expect(calls).toHaveLength(1);
    expect(result.code).toBe(4);
    expect(result.report?.workers[0]).toMatchObject({ outcome: 'not_returned', reason: error });
  });

  it('a team with no parked helper and a leftover partial sleep is awake, and the leftover sleep is removed', async () => {
    writeConfig(baseConfig([worker('worker-1', 1)], { sleep: { phase: 'partial', reason: 'user', owner: DEAD_OWNER, requested_at: NOW, updated_at: NOW } }));

    const result = await wakeTeam(teamName, cwd);

    expect(result).toEqual({ code: 0, reason: null, message: `Team "${teamName}" is already awake.`, report: null });
    expect(calls).toHaveLength(0);
    expect(readConfigFile().sleep).toBeUndefined();
  });

  it('a wake that stopped after its last helper, before the sleep was removed, is finished by the next wake', async () => {
    writeConfig(baseConfig([worker('worker-1', 1)], { sleep: { phase: 'waking', reason: 'user', owner: DEAD_OWNER, requested_at: NOW, updated_at: NOW } }));

    const result = await wakeTeam(teamName, cwd);

    expect(result.code).toBe(0);
    expect(result.message).toBe(`Team "${teamName}" is already awake.`);
    expect(readConfigFile().sleep).toBeUndefined();
  });

  it('a second wake while the first one runs does no work and reports that the wake is in progress', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const startedSignal = new Promise<void>((resolve) => { started = resolve; });
    answer = async (input) => {
      started();
      await gate;
      return back(input);
    };

    const first = wakeTeam(teamName, cwd);
    await startedSignal;
    const second = await wakeTeam(teamName, cwd);
    release();
    const done = await first;

    expect(second).toMatchObject({ code: 4, reason: 'wake_in_progress' });
    expect(calls).toHaveLength(1);
    expect(done.code).toBe(0);
    // Only the wake that did the work records an event.
    expect(await readTeamEventsByType(teamName, 'team_wake', cwd)).toHaveLength(1);
  });

  it('refuses a helper whose earlier cleanup is pending when the team has no tmux server identity to move into, and writes nothing', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked({ cleanup_pending: true }) })]));
    const before = readFileSync(configPath(), 'utf8');

    const result = await wakeTeam(teamName, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'tmux_server_identity_missing' });
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
    expect(calls).toHaveLength(0);
    expect(readWakeReport(cwd, teamName)).toBeNull();
  });

  it('refuses a Claude session that is not the leader, and writes nothing', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'session-2';
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    const before = readFileSync(configPath(), 'utf8');

    const result = await wakeTeam(teamName, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'not_leader', message: `Run omc team takeover ${teamName} first.` });
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
    expect(calls).toHaveLength(0);
  });

  it('a required variable missing everywhere stops the wake before any recovery, and leaves the configuration byte for byte', async () => {
    process.env.OMC_TEAM_PREFLIGHT = '1';
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    const before = readFileSync(configPath(), 'utf8');

    const result = await wakeTeam(teamName, cwd);

    expect(result).toMatchObject({ code: 2, reason: 'preflight_failed' });
    expect(result.message).toContain('REQUIRED_TEST_VAR is not set');
    expect(calls).toHaveLength(0);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  it('a required variable that is only in the helper launch environment lets the wake go on', async () => {
    process.env.OMC_TEAM_PREFLIGHT = '1';
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked(), launch_env: { REQUIRED_TEST_VAR: 'from-launch' } })]));

    const result = await wakeTeam(teamName, cwd);

    expect(result.code).toBe(0);
    expect(calls.map((call) => call.workerName)).toEqual(['worker-1']);
  });

  it('a helper whose death is not proven keeps its pane and its parked record, with the reason worker_process_not_proven_dead and the error as the cause', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked({ pane_id: '%9' }), pane_id: '%5' })]));
    answer = async (input) => failed(input, 'launch_descriptor_unresolvable');

    const result = await wakeTeam(teamName, cwd);

    const saved = readConfigFile().workers[0]!;
    expect(saved.pane_id).toBe('%5');
    expect(saved.parked).toMatchObject({ pane_id: '%9' });
    expect(result.report?.workers[0]).toMatchObject({
      reason: 'worker_process_not_proven_dead',
      cause: 'launch_descriptor_unresolvable',
    });
  });

  it('a busy recovery ends the loop, and the helpers after it are not attempted', async () => {
    writeConfig(baseConfig(
      [
        worker('worker-1', 1, { parked: parked() }),
        worker('worker-2', 2, { parked: parked() }),
        worker('worker-3', 3, { parked: parked() }),
      ],
      {
        active_recovery: {
          request_id: 'r-busy', recovery_id: 'rec-busy', worker_name: 'worker-2', owner_epoch: 1, owner_nonce: 'n',
          phase: 'active', state_revision: 1, created_at: NOW, updated_at: NOW,
        },
      },
    ));
    answer = async (input) => failed(input, 'team_mutation_busy');

    const result = await wakeTeam(teamName, cwd);

    expect(calls.map((call) => call.workerName)).toEqual(['worker-2']);
    expect(result.code).toBe(4);
    expect(result.report?.workers.map((entry) => [entry.name, entry.outcome, entry.reason])).toEqual([
      ['worker-1', 'not_attempted', 'blocked_by:worker-2'],
      ['worker-2', 'not_returned', 'team_mutation_busy'],
      ['worker-3', 'not_attempted', 'blocked_by:worker-2'],
    ]);
  });

  it('writes the wake report, which reads back with the outcome of every helper', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })]));
    state.tasks = [{ id: '3', subject: 'Add retry', owner: 'worker-1', status: 'in_progress' }];

    const result = await wakeTeam(teamName, cwd, { host: { paneId: '%0', leader: 'ready' } });
    const report = readWakeReport(cwd, teamName);

    expect(result.code).toBe(0);
    expect(report).toMatchObject({ schema_version: 1, team: teamName, leader: 'ready', attach: null });
    expect(report?.finished_at).not.toBeNull();
    expect(report?.workers[0]).toMatchObject({ name: 'worker-1', outcome: 'resumed', task_id: '3', task_subject: 'Add retry' });
    expect(report?.workers[1]).toMatchObject({ name: 'worker-2', outcome: 'resumed', task_id: null });
  });

  it('a failure after a helper came back leaves the team partial rather than asleep, and the wake reports 4', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })]));
    state.failCheckpointsFor = 'worker-2';

    const result = await wakeTeam(teamName, cwd);

    expect(readConfigFile().sleep).toMatchObject({ phase: 'partial' });
    expect(result).toMatchObject({ code: 4, reason: 'wake_failed' });
    expect(result.report?.error).toContain('checkpoint_unreadable');
    expect(result.report?.workers[0]).toMatchObject({ name: 'worker-1', outcome: 'resumed' });
  });

  it('a failure before any helper came back restores the sleep the wake found, and reports 2', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    state.failCheckpointsFor = 'worker-1';

    const result = await wakeTeam(teamName, cwd);

    expect(readConfigFile().sleep).toMatchObject({ phase: 'asleep' });
    expect(result).toMatchObject({ code: 2, reason: 'wake_failed' });
    expect(calls).toHaveLength(0);
  });

  it('joins a recovery that is still waiting, with its own request ID and conversation mode', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })]));
    state.pending = { workerName: 'worker-1', requestId: 'waiting-request', resumeConversation: true, afterAttempt: false };

    const result = await wakeTeam(teamName, cwd);

    expect(result.code).toBe(0);
    expect(calls.map((call) => [call.workerName, call.requestId, call.resumeConversation])).toEqual([
      ['worker-1', 'waiting-request', true],
      ['worker-2', expect.any(String), true],
    ]);
  });

  it('a failed return whose request is still waiting holds the loop, and the helpers after it are not attempted', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })]));
    state.pending = { workerName: 'worker-1', requestId: 'waiting-request', resumeConversation: true, afterAttempt: true };
    answer = async (input) => failed(input, 'recovery_request_timeout');

    const result = await wakeTeam(teamName, cwd);

    expect(calls.map((call) => call.workerName)).toEqual(['worker-1']);
    expect(result.code).toBe(4);
    expect(result.report?.workers.map((entry) => [entry.name, entry.outcome, entry.reason])).toEqual([
      ['worker-1', 'not_returned', 'recovery_request_timeout'],
      ['worker-2', 'not_attempted', 'blocked_by:worker-1'],
    ]);
    // The cause would only repeat the reason, so the row has none.
    expect(result.report?.workers[0]).not.toHaveProperty('cause');
  });

  it('a failed return of a recovery that still runs puts its last transient failure into the cause, and the reason stays', async () => {
    writeConfig(baseConfig(
      [worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })],
      {
        active_recovery: {
          request_id: 'r-running', recovery_id: 'rec-running', worker_name: 'worker-1', owner_epoch: 1, owner_nonce: 'n',
          phase: 'active', state_revision: 1, created_at: NOW, updated_at: NOW,
          last_failure: 'worker_startup_evidence_missing_pane_busy',
        },
      },
    ));
    answer = async (input) => failed(input, 'recovery_request_timeout');

    const result = await wakeTeam(teamName, cwd);

    expect(calls.map((call) => call.workerName)).toEqual(['worker-1']);
    expect(result.report?.workers.map((entry) => [entry.name, entry.outcome, entry.reason, entry.cause])).toEqual([
      ['worker-1', 'not_returned', 'recovery_request_timeout', 'recovery_request_timeout: worker_startup_evidence_missing_pane_busy'],
      ['worker-2', 'not_attempted', 'blocked_by:worker-1', undefined],
    ]);
  });

  it('takes the last-saved text and its time from the task checkpoint when the status has no reason', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    state.tasks = [{ id: '3', subject: 'Add retry', owner: 'worker-1', status: 'in_progress', version: 2 }];
    state.checkpoint = { resume_payload: { note: 'x'.repeat(400) }, updated_at: '2026-12-31T05:00:00.000Z' };

    const result = await wakeTeam(teamName, cwd);
    const entry = result.report?.workers[0];

    expect(entry?.last_saved).toBe('x'.repeat(300));
    expect(entry?.last_saved_at).toBe('2026-12-31T05:00:00.000Z');
  });

  it.each([
    ['the helper text inside the runtime envelope', { summary: 'Did the retry' }, 'Did the retry'],
    ['a JSON value when the helper payload has no text field', { cursor: 4 }, '{"cursor":4}'],
  ])('reads the last-saved %s through the runtime envelope, with no time', async (_label, helperPayload, expected) => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    state.tasks = [{ id: '3', subject: 'Add retry', owner: 'worker-1', status: 'in_progress', version: 2 }];
    state.checkpoint = {
      resume_payload: { source: 'omc-runtime', reason: 'worker_stopped', note: 'runtime note', last_status: {}, previous_payload: helperPayload },
      updated_at: '2026-12-31T05:00:00.000Z',
    };

    const result = await wakeTeam(teamName, cwd);
    const entry = result.report?.workers[0];

    expect(entry).toMatchObject({ last_saved: expected, last_saved_at: null });
  });

  it('reports no last-saved text or time when the runtime envelope carries no helper payload', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    state.tasks = [{ id: '3', subject: 'Add retry', owner: 'worker-1', status: 'in_progress', version: 2 }];
    state.checkpoint = {
      resume_payload: { source: 'omc-runtime', reason: 'worker_stopped', note: 'runtime note', last_status: {}, previous_payload: null },
      updated_at: '2026-12-31T05:00:00.000Z',
    };

    const result = await wakeTeam(teamName, cwd);
    const entry = result.report?.workers[0];

    expect(entry).toMatchObject({ last_saved: null, last_saved_at: null });
  });

  it('a team with no sleep, one running helper and one parked helper stays without sleep after a failure', async () => {
    const config = baseConfig([
      worker('worker-1', 1, { pane_id: '%5' }),
      worker('worker-2', 2, { parked: parked() }),
    ]);
    delete config.sleep;
    writeConfig(config);
    state.failCheckpointsFor = 'worker-2';

    const result = await wakeTeam(teamName, cwd);

    expect(readConfigFile().sleep).toBeUndefined();
    expect(result).toMatchObject({ code: 2, reason: 'wake_failed' });
    expect(calls).toHaveLength(0);
  });

  it('a helper still on its pane and not parked is left out of the report of a wake, which counts only parked helpers', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { pane_id: '%5' })]));

    const result = await wakeTeam(teamName, cwd);

    expect(calls.map((call) => call.workerName)).toEqual(['worker-1']);
    expect(result.code).toBe(0);
    expect(result.report?.workers.map((entry) => entry.name)).toEqual(['worker-1']);
  });

  it('a joined request that fails gets at most one fresh attempt after it, two starts in all', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })]));
    state.pending = { workerName: 'worker-1', requestId: 'waiting-request', resumeConversation: true, afterAttempt: false, endsOnAttempt: true };
    answer = async (input) => (input.workerName === 'worker-1'
      ? failed(input, 'worker_startup_not_ready', { conversation: input.resumeConversation ? 'resumed' : 'fresh' })
      : back(input));

    const result = await wakeTeam(teamName, cwd);

    expect(calls.map((call) => [call.workerName, call.requestId, call.resumeConversation])).toEqual([
      ['worker-1', 'waiting-request', true],
      ['worker-1', expect.any(String), undefined],
      ['worker-2', expect.any(String), true],
    ]);
    expect(result.code).toBe(4);
    expect(result.report?.workers.map((entry) => [entry.name, entry.outcome, entry.reason])).toEqual([
      ['worker-1', 'not_returned', 'worker_startup_not_ready'],
      ['worker-2', 'resumed', null],
    ]);
  });

  it('a recovery a dead owner left in flight is the first attempt of its helper, and no new start follows its failure', async () => {
    writeConfig(baseConfig(
      [worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })],
      {
        runtime_owner_epoch: { epoch: 1, nonce: 'n', pid: DEAD_PID, process_started_at: 'linux:1', created_at: NOW },
        active_recovery: {
          request_id: 'dead-request', recovery_id: 'rec-dead', worker_name: 'worker-1', owner_epoch: 1, owner_nonce: 'n',
          phase: 'active', state_revision: 1, created_at: NOW, updated_at: NOW,
        },
      },
    ));
    state.pending = { workerName: 'worker-1', requestId: 'dead-request', resumeConversation: true, afterAttempt: false };
    answer = async (input) => failed(input, 'worker_startup_not_ready', { conversation: 'resumed' });

    const result = await wakeTeam(teamName, cwd);

    expect(calls.map((call) => [call.workerName, call.requestId])).toEqual([['worker-1', 'dead-request']]);
    expect(result.code).toBe(4);
    expect(result.report?.workers[0]).toMatchObject({ name: 'worker-1', outcome: 'not_returned', reason: 'worker_startup_not_ready' });
  });
});

describe('readWakeReport', () => {
  it('reads a report written before the checked marker existed, its rows unchecked, and one whose checked row has an empty list', () => {
    const path = wakeReportPath(cwd, teamName);
    mkdirSync(join(path, '..'), { recursive: true });
    const row = { reason: null, task_id: null, task_subject: null, last_saved: null, last_saved_at: null };
    writeFileSync(path, JSON.stringify({
      schema_version: 1, team: teamName, reason: 'user', started_at: NOW, finished_at: NOW, error: null, leader: null, attach: null,
      owner: DEAD_OWNER,
      workers: [
        { name: 'worker-1', outcome: 'resumed', ...row, missing_env: ['WAKE_TEST_OLD_VAR'] },
        { name: 'worker-2', outcome: 'resumed', ...row, missing_env: [], missing_env_checked: true },
      ],
    }));

    const report = readWakeReport(cwd, teamName);

    expect(report?.workers.map((entry) => [entry.missing_env, entry.missing_env_checked])).toEqual([
      [['WAKE_TEST_OLD_VAR'], undefined],
      [[], true],
    ]);
  });
});

describe('the team_wake event', () => {
  it('records one event with the helpers back out of all, when every helper is back', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })]));

    const result = await wakeTeam(teamName, cwd);

    expect(result.code).toBe(0);
    const events = await readTeamEventsByType(teamName, 'team_wake', cwd);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'team_wake', worker: 'leader-fixed', reason: '2/2' });
  });

  it('records one event for a partial wake, with the helpers back out of all', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() }), worker('worker-2', 2, { parked: parked() })]));
    answer = async (input) => (input.workerName === 'worker-2'
      ? failed(input, 'worker_startup_not_ready', { conversation: 'resumed' })
      : back(input));

    const result = await wakeTeam(teamName, cwd);

    expect(result.code).toBe(4);
    const events = await readTeamEventsByType(teamName, 'team_wake', cwd);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reason: '1/2' });
  });

  it('records no event when the team is already awake or the wake is refused', async () => {
    writeConfig(baseConfig([worker('worker-1', 1)]));
    expect(await wakeTeam(teamName, cwd)).toMatchObject({ code: 0, message: `Team "${teamName}" is already awake.` });

    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })], { lifecycle_state: 'shutting_down' }));
    expect(await wakeTeam(teamName, cwd)).toMatchObject({ code: 2, reason: 'team_not_active' });

    expect(await readTeamEventsByType(teamName, 'team_wake', cwd)).toEqual([]);
  });

  it('keeps the wake result when the event cannot be written', async () => {
    writeConfig(baseConfig([worker('worker-1', 1, { parked: parked() })]));
    // The events log is a directory, so the append fails while the wake itself succeeds.
    mkdirSync(absPath(cwd, TeamPaths.events(teamName)), { recursive: true });

    const result = await wakeTeam(teamName, cwd);

    expect(result.code).toBe(0);
    expect(readConfigFile().sleep).toBeUndefined();
  });
});
