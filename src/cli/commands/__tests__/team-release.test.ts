import { describe, it, expect, afterEach, beforeEach, vi, type MockInstance } from 'vitest';
import { teamCommand } from '../team.js';
import type { ScaleReleaseResult } from '../../../team/scaling.js';

const releaseMocks = vi.hoisted(() => ({
  readTeamConfig: vi.fn(),
  scaleDown: vi.fn(),
  getWorkerProviderLiveness: vi.fn(),
}));

vi.mock('../../../team/monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/monitor.js')>();
  return { ...actual, readTeamConfig: releaseMocks.readTeamConfig };
});

vi.mock('../../../team/scaling.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/scaling.js')>();
  return { ...actual, scaleDown: releaseMocks.scaleDown };
});

vi.mock('../../../team/worker-provider-liveness.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/worker-provider-liveness.js')>();
  return { ...actual, getWorkerProviderLiveness: releaseMocks.getWorkerProviderLiveness };
});

const INSTANCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RECORD = '/repo/.omc/state/team/t/releases/worker-2-op-1.json';

function teamConfig(workers: string[], lifecycleState?: 'active' | 'shutting_down' | 'stopped') {
  return {
    name: 't',
    instance_id: INSTANCE_ID,
    lifecycle_state: lifecycleState,
    workers: workers.map((name, index) => ({ name, index: index + 1 })),
  };
}

function releaseResult(overrides: Partial<ScaleReleaseResult>): ScaleReleaseResult {
  return {
    ok: true,
    removedWorkers: ['worker-2'],
    newWorkerCount: 1,
    returnedTaskIds: [],
    keptWorktrees: [],
    releaseRecordPath: RECORD,
    ...overrides,
  };
}

describe('teamCommand release', () => {
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;

  const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
  const refusals = () => errorSpy.mock.calls.map((call) => call.map(String).join(' '));

  beforeEach(() => {
    releaseMocks.readTeamConfig.mockReset();
    releaseMocks.scaleDown.mockReset();
    releaseMocks.getWorkerProviderLiveness.mockReset();
    vi.stubEnv('OMC_TEAM_WORKER', '');
    vi.stubEnv('OMX_TEAM_WORKER', '');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = 0;
  });

  it('says the other workers keep running and names the live worker that takes the returned task', async () => {
    releaseMocks.readTeamConfig
      .mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']))
      .mockResolvedValueOnce(teamConfig(['worker-1']));
    releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({ newWorkerCount: 1, returnedTaskIds: ['3'] }));
    releaseMocks.getWorkerProviderLiveness.mockResolvedValueOnce('alive');

    await teamCommand(['release', 't', 'worker-2']);

    expect(releaseMocks.scaleDown).toHaveBeenCalledWith('t', process.cwd(), {
      workerNames: ['worker-2'],
      force: false,
      release: true,
    });
    expect(releaseMocks.getWorkerProviderLiveness).toHaveBeenCalledWith(
      't',
      process.cwd(),
      INSTANCE_ID,
      expect.objectContaining({ name: 'worker-1' }),
    );
    expect(process.exitCode ?? 0).toBe(0);
    expect(printed()).toBe([
      'Released worker-2. The other workers keep running.',
      'Task 3 has no worker now. Give it to worker-1 with:',
      `  omc team api send-message --input '{"team_name":"t","from_worker":"leader-fixed","to_worker":"worker-1","body":"Claim task 3 and do it."}' --json`,
      `Record: ${RECORD}`,
    ].join('\n'));
  });

  it('says no running worker can take the returned task when no remaining worker is alive', async () => {
    releaseMocks.readTeamConfig
      .mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']))
      .mockResolvedValueOnce(teamConfig(['worker-1']));
    releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({ newWorkerCount: 1, returnedTaskIds: ['3'] }));
    releaseMocks.getWorkerProviderLiveness.mockResolvedValueOnce('dead');

    await teamCommand(['release', 't', 'worker-2']);

    expect(printed()).toBe([
      'Released worker-2. The other workers keep running.',
      'Task 3 has no worker now, and no running worker can take it.',
      `Record: ${RECORD}`,
    ].join('\n'));
  });

  it('says the team has no workers left after the last worker, and names the shutdown command', async () => {
    releaseMocks.readTeamConfig
      .mockResolvedValueOnce(teamConfig(['worker-1']))
      .mockResolvedValueOnce(teamConfig([]));
    releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({
      removedWorkers: ['worker-1'],
      newWorkerCount: 0,
      returnedTaskIds: ['3'],
    }));

    await teamCommand(['release', 't', 'worker-1']);

    expect(releaseMocks.getWorkerProviderLiveness).not.toHaveBeenCalled();
    expect(printed()).toBe([
      'Released worker-1. The team has no workers left; stop it with: omc team shutdown t.',
      'Task 3 has no worker now, and no running worker can take it.',
      `Record: ${RECORD}`,
    ].join('\n'));
  });

  it('prints the kept worktree with its reason before the record path', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({
      newWorkerCount: 1,
      keptWorktrees: [{
        worker: 'worker-2',
        path: '/repo/.omc/team/t/worktrees/worker-2',
        branch: 'omc-team/t/worker-2',
        reason: 'worktree_dirty',
      }],
    }));

    await teamCommand(['release', 't', 'worker-2']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(printed()).toBe([
      'Released worker-2. The other workers keep running.',
      'Kept its worktree with unsaved work: /repo/.omc/team/t/worktrees/worker-2 (worktree_dirty)',
      `Record: ${RECORD}`,
    ].join('\n'));
  });

  it('names the stale worker when an unfinished earlier release blocks this one', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce({ ok: false, error: 'release_unfinished:worker-2' });

    await teamCommand(['release', 't', 'worker-1']);

    expect(process.exitCode).toBe(1);
    expect(printed()).toBe('');
    expect(refusals()).toEqual(['Release of worker-2 is unfinished. Run: omc team release t worker-2']);
  });

  it.each([
    ['team_mutation_busy', 'Another change of this team is in progress. Nothing was stopped. Run the same command again in a minute.'],
    ['team_instance_authority_missing', 'worker-2 was not released: team_instance_authority_missing. Run the same command again.'],
  ])('refuses with exit code 1 when scaleDown returns %s', async (code, text) => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce({ ok: false, error: code });

    await teamCommand(['release', 't', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(refusals()).toEqual([text]);
  });

  it('refuses with the busy text when scaleDown throws it', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockRejectedValueOnce(new Error('team_mutation_busy'));

    await teamCommand(['release', 't', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(refusals()).toEqual([
      'Another change of this team is in progress. Nothing was stopped. Run the same command again in a minute.',
    ]);
  });

  it('refuses a team that has no state without releasing anything', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(null);

    await teamCommand(['release', 't', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['No team state found for t.']);
  });

  it('refuses a worker that is not in the team and points to the status command', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1']));

    await teamCommand(['release', 't', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['worker-2 is not in the team. See: omc team status t']);
  });

  it('refuses a team that is shutting down', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2'], 'shutting_down'));

    await teamCommand(['release', 't', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['t is shutting down.']);
  });

  it('refuses inside a team worker process without reading the team', async () => {
    vi.stubEnv('OMC_TEAM_WORKER', 't/worker-1');

    await teamCommand(['release', 't', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.readTeamConfig).not.toHaveBeenCalled();
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['A team worker cannot run this command. Ask the leader.']);
  });
});
