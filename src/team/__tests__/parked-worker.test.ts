import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RecoverySagaInput } from '../recovery-saga.js';
import type { RecoverDeadWorkerOwnerInput } from '../runtime-owner-client.js';
import {
  buildRecoveryPaneContext,
  executeRecoverDeadWorkerV2Owner,
  finalizeRecoveryOwnerResult,
  teamSleepBlocksRecovery,
} from '../runtime-v2.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { WorkerPaneOwnership } from '../tmux-session.js';
import type {
  RecoverDeadWorkerV2Result,
  TeamConfig,
  TeamSleepState,
  WorkerInfo,
  WorkerLaunchDescriptor,
  WorkerParked,
} from '../types.js';

vi.mock('../cli-detection.js', async importOriginal => ({
  ...await importOriginal<typeof import('../cli-detection.js')>(),
  resolvePreflightBinaryPath: vi.fn(() => ({ path: '/bin/echo' })),
}));

const TEAM = 'parked-team';
const WORKER = 'worker-1';
const INSTANCE_ID = '55555555-5555-4555-8555-555555555555';
const NOW = '2026-12-31T00:00:00.000Z';
const DESCRIPTOR_ARGS = ['--dangerously-skip-permissions', '--model', 'opus'];

const descriptor: WorkerLaunchDescriptor = {
  schema_version: 1,
  provider: 'claude',
  model: null,
  binary: '/bin/echo',
  args: DESCRIPTOR_ARGS,
};

let previousHome: string | undefined;
let roots: string[] = [];

beforeEach(() => {
  previousHome = process.env.HOME;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

/** A state root that doubles as HOME, so lock and state paths stay inside it. */
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'parked-worker-'));
  roots.push(root);
  process.env.HOME = root;
  return root;
}

function parkedRecord(
  conversation: WorkerParked['conversation'] = { provider: 'claude', session_id: 's-1', transcript_path: null },
): WorkerParked {
  return { pane_id: '%5', reason: 'sleep', interrupted: false, parked_at: NOW, conversation };
}

function sleepOf(phase: TeamSleepState['phase']): TeamSleepState {
  return {
    phase,
    reason: 'user',
    owner: { pid: process.pid, process_started_at: 'process-start' },
    requested_at: NOW,
    updated_at: NOW,
  };
}

const ownerInput = {
  teamName: TEAM,
  cwd: '/workspace',
  workerName: WORKER,
  requestId: 'request-a',
  instanceId: INSTANCE_ID,
};

/** A config whose worker is parked and whose recovery is reserved at revision 5, as in the finalization tests. */
function recoveringConfig(parked: WorkerParked): TeamConfig {
  return {
    name: TEAM,
    instance_id: INSTANCE_ID,
    worker_count: 1,
    workers: [{ name: WORKER, index: 1, parked } as WorkerInfo],
    agent_type: 'claude',
    created_at: NOW,
    tmux_session: `${TEAM}:0`,
    state_revision: 5,
    runtime_owner_epoch: {
      epoch: 2, nonce: 'owner-nonce', pid: process.pid, process_started_at: 'process-start', created_at: NOW,
    },
    active_recovery: {
      request_id: 'request-a',
      recovery_id: 'recovery-a',
      worker_name: WORKER,
      owner_epoch: 2,
      owner_nonce: 'owner-nonce',
      phase: 'reserved',
      state_revision: 5,
      created_at: NOW,
      updated_at: NOW,
    },
  } as TeamConfig;
}

/** Runs the finalization over one in-memory config and returns the result with every config it saved. */
async function finalize(parked: WorkerParked, result: RecoverDeadWorkerV2Result) {
  let persisted = recoveringConfig(parked);
  const saved: TeamConfig[] = [];
  const returned = await finalizeRecoveryOwnerResult(ownerInput, 'recovery-a', result, {
    readRevisionedConfig: async () => ({ config: persisted, stateRevision: persisted.state_revision ?? 5 }),
    saveConfigAtRevision: async (config, _expectedRevision, _cwd, afterCommit) => {
      saved.push(config);
      persisted = config;
      await afterCommit?.();
      return true;
    },
    publishFinal: (_input, _recoveryId, published) => published,
  });
  return { returned, saved };
}

describe('parked record at the end of a recovery', () => {
  it('drops the recovered worker parked record in the revision that releases the recovery', async () => {
    // Before the change the parked record survives a recovered worker, so this fails on the old code.
    const result: RecoverDeadWorkerV2Result = {
      outcome: 'recovered', committed: true, oldPaneId: '%5', newPaneId: '%2',
      requeuedTaskIds: ['1'], continuationSequenceByTask: { '1': 4 }, stateRevision: 6,
      activation: 'active', manifestSync: 'synced', servicesSync: 'synced', warnings: [],
      requestId: 'request-a', recoveryId: 'recovery-a', teamName: TEAM, workerName: WORKER,
      updatedAt: NOW,
    };
    const { returned, saved } = await finalize(parkedRecord(), result);

    expect(returned).toBe(result);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.active_recovery).toBeUndefined();
    expect(saved[0]?.last_recovery).toMatchObject({ recovery_id: 'recovery-a', phase: 'adopted', state_revision: 6 });
    expect(saved[0]?.workers[0]?.parked).toBeUndefined();
  });

  it('keeps the parked record when the recovery fails, so a later attempt reopens the same conversation', async () => {
    // Guard: the old code keeps it too; the change must not drop it on a failed recovery.
    const result: RecoverDeadWorkerV2Result = {
      outcome: 'failed', committed: false, error: 'team_session_dead',
      requestId: 'request-a', recoveryId: 'recovery-a', teamName: TEAM, workerName: WORKER,
      updatedAt: NOW,
    };
    const { saved } = await finalize(parkedRecord(), result);

    expect(saved).toHaveLength(1);
    expect(saved[0]?.workers[0]?.parked).toEqual(parkedRecord());
    expect(saved[0]?.last_recovery).toMatchObject({ recovery_id: 'recovery-a', phase: 'failed' });
  });
});

describe('conversation of a parked worker', () => {
  const ownership: WorkerPaneOwnership = {
    provider: 'tmux', providerTarget: `${TEAM}:0`, paneId: '%2', splitTarget: '%0',
    leaderPaneId: '%0', reservedPaneIds: [], source: 'split',
  };

  function workerWith(parked: WorkerParked, root: string): WorkerInfo {
    return { name: WORKER, index: 1, role: 'executor', assigned_tasks: [], worker_cli: 'claude', working_dir: root, parked } as WorkerInfo;
  }

  async function contextOf(root: string, worker: WorkerInfo) {
    const input: RecoverDeadWorkerOwnerInput = {
      teamName: TEAM, cwd: root, workerName: WORKER, requestId: 'request-b', instanceId: INSTANCE_ID, resumeConversation: true,
    };
    const saga: RecoverySagaInput = {
      requestId: 'request-b', recoveryId: 'recovery-b', teamName: TEAM, workerName: WORKER,
      replacementGeneration: 1, adoptionToken: 'adoption-token',
    };
    return buildRecoveryPaneContext(input, saga, worker, descriptor, ownership, 'pane-attempt-b', INSTANCE_ID);
  }

  it('reopens the conversation the worker was parked in, with no record of its current launch', async () => {
    // Before the change the decision reads only the record file, which is absent here, so the old code starts fresh.
    const root = tempRoot();
    const transcript = join(root, 'session-s-1.jsonl');
    writeFileSync(transcript, '');
    const pending = await contextOf(root, workerWith(parkedRecord({ provider: 'claude', session_id: 's-1', transcript_path: transcript }), root));

    expect(pending.conversation).toMatchObject({ conversation: 'resumed', session_id: 's-1', transcript_path: transcript });
    expect(pending.gate.providerArgv).toEqual(['/bin/echo', '--resume', 's-1', ...DESCRIPTOR_ARGS]);
  });

  it('starts fresh with the reason when the parked transcript is gone', async () => {
    // Before the change the reason is conversation_not_recorded, so this fails on the old code.
    const root = tempRoot();
    const gone = join(root, 'gone.jsonl');
    const pending = await contextOf(root, workerWith(parkedRecord({ provider: 'claude', session_id: 's-1', transcript_path: gone }), root));

    expect(pending.conversation).toMatchObject({ conversation: 'fresh', reason: 'transcript_missing', session_id: 's-1' });
    expect(pending.gate.providerArgv).toEqual(['/bin/echo', ...DESCRIPTOR_ARGS]);
  });
});

describe('team sleep and recovery', () => {
  it.each(['stopping', 'partial', 'asleep'] as const)('blocks recovery while the team is %s', phase => {
    // Before the change the sleep phase is ignored, so this fails on the old code.
    expect(teamSleepBlocksRecovery({ sleep: sleepOf(phase) } as TeamConfig)).toBe(true);
  });

  it('lets a waking team and an awake team recover', () => {
    expect(teamSleepBlocksRecovery({ sleep: sleepOf('waking') } as TeamConfig)).toBe(false);
    expect(teamSleepBlocksRecovery({} as TeamConfig)).toBe(false);
  });

  it('answers team_mutation_busy to a recovery request while the team is stopping, and writes nothing', async () => {
    // Before the change the request goes on to reserve a recovery, so this fails on the old code.
    const root = tempRoot();
    const configPath = absPath(root, TeamPaths.config(TEAM));
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: TEAM, instance_id: INSTANCE_ID, task: 'parked team', agent_type: 'claude',
      worker_launch_mode: 'interactive', worker_count: 1, max_workers: 20,
      workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: [], worker_cli: 'claude', working_dir: root, launch_descriptor: descriptor }],
      created_at: NOW, tmux_session: `${TEAM}:0`, next_task_id: 1, state_revision: 1,
      sleep: sleepOf('stopping'),
    }));
    writeFileSync(absPath(root, TeamPaths.manifest(TEAM)), JSON.stringify({ schema_version: 2, instance_id: INSTANCE_ID }));

    await expect(executeRecoverDeadWorkerV2Owner({
      teamName: TEAM, cwd: root, workerName: WORKER, requestId: 'request-c', instanceId: INSTANCE_ID,
    })).resolves.toMatchObject({ outcome: 'failed', committed: false, error: 'team_mutation_busy' });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).active_recovery).toBeUndefined();
  });
});
