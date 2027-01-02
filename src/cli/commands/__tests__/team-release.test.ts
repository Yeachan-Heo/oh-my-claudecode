import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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
const RECORD = '/repo/.omc/state/team/demo/releases/worker-2-op-1.json';

function teamConfig(workers: string[], lifecycleState?: 'active' | 'shutting_down' | 'stopped') {
  return {
    name: 'demo',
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
  let isolationDir: string;

  const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
  const refusals = () => errorSpy.mock.calls.map((call) => call.map(String).join(' '));

  beforeEach(() => {
    // Home and OMC state point into a temporary folder, and the host session variables are cleared.
    isolationDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-release-')));
    vi.stubEnv('HOME', isolationDir);
    vi.stubEnv('USERPROFILE', isolationDir);
    vi.stubEnv('OMC_HOME', join(isolationDir, 'omc-home'));
    vi.stubEnv('CLAUDE_SESSION_ID', '');
    vi.stubEnv('CLAUDECODE_SESSION_ID', '');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
    // The plugin root changes the PowerShell form when omc is not on PATH, so it is cleared too.
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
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
    rmSync(isolationDir, { recursive: true, force: true });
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

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(releaseMocks.scaleDown).toHaveBeenCalledWith('demo', process.cwd(), {
      workerNames: ['worker-2'],
      force: false,
      release: true,
    });
    expect(releaseMocks.getWorkerProviderLiveness).toHaveBeenCalledWith(
      'demo',
      process.cwd(),
      INSTANCE_ID,
      expect.objectContaining({ name: 'worker-1' }),
    );
    expect(process.exitCode ?? 0).toBe(0);
    expect(printed()).toBe([
      'Released worker-2. The other workers keep running.',
      'Task 3 has no worker now. Give it to worker-1 with:',
      `  omc team api send-message --input '{"team_name":"demo","from_worker":"leader-fixed","to_worker":"worker-1","body":"Claim task 3 and do it."}' --json`,
      `Record: ${RECORD}`,
    ].join('\n'));
  });

  it.each([
    ['win32', 'codex', `in bash: omc team api send-message --input '{"team_name":"demo","from_worker":"leader-fixed","to_worker":"worker-1","body":"Claim task 3 and do it."}' --json; in PowerShell: [Console]::InputEncoding=$OutputEncoding=[System.Text.UTF8Encoding]::new($false); '{"team_name":"demo","from_worker":"leader-fixed","to_worker":"worker-1","body":"Claim task 3 and do it."}' | omc team api send-message --input - --json`],
    ['win32', 'claude', `in bash: omc team api send-message --input '{"team_name":"demo","from_worker":"leader-fixed","to_worker":"worker-1","body":"Claim task 3 and do it."}' --json; in PowerShell: [Console]::InputEncoding=$OutputEncoding=[System.Text.UTF8Encoding]::new($false); '{"team_name":"demo","from_worker":"leader-fixed","to_worker":"worker-1","body":"Claim task 3 and do it."}' | omc team api send-message --input - --json`],
    ['linux', 'codex', `omc team api send-message --input '{"team_name":"demo","from_worker":"leader-fixed","to_worker":"worker-1","body":"Claim task 3 and do it."}' --json`],
  ])('gives the send command in both shells on win32 and in bash elsewhere, on %s for a %s worker', async (platform, agentType, command) => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      releaseMocks.readTeamConfig
        .mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']))
        .mockResolvedValueOnce({ ...teamConfig(['worker-1']), workers: [{ name: 'worker-1', index: 1, worker_cli: agentType }] });
      releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({ newWorkerCount: 1, returnedTaskIds: ['3'] }));
      releaseMocks.getWorkerProviderLiveness.mockResolvedValueOnce('alive');

      await teamCommand(['release', 'demo', 'worker-2']);

      expect(printed()).toBe([
        'Released worker-2. The other workers keep running.',
        'Task 3 has no worker now. Give it to worker-1 with:',
        `  ${command}`,
        `Record: ${RECORD}`,
      ].join('\n'));
    } finally {
      if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    }
  });

  it('says no running worker can take the returned task when no remaining worker is alive', async () => {
    releaseMocks.readTeamConfig
      .mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']))
      .mockResolvedValueOnce(teamConfig(['worker-1']));
    releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({ newWorkerCount: 1, returnedTaskIds: ['3'] }));
    releaseMocks.getWorkerProviderLiveness.mockResolvedValueOnce('dead');

    await teamCommand(['release', 'demo', 'worker-2']);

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

    await teamCommand(['release', 'demo', 'worker-1']);

    expect(releaseMocks.getWorkerProviderLiveness).not.toHaveBeenCalled();
    expect(printed()).toBe([
      'Released worker-1. The team has no workers left; stop it with: omc team shutdown demo.',
      'Task 3 has no worker now, and no running worker can take it.',
      `Record: ${RECORD}`,
    ].join('\n'));
  });

  it('prints the kept worktree with its reason and branch before the record path', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({
      newWorkerCount: 1,
      keptWorktrees: [{
        worker: 'worker-2',
        path: '/repo/.omc/team/demo/worktrees/worker-2',
        branch: 'omc-team/demo/worker-2',
        reason: 'worktree_unmerged',
      }],
    }));

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode ?? 0).toBe(0);
    expect(printed()).toBe([
      'Released worker-2. The other workers keep running.',
      'Kept its worktree with unsaved work: /repo/.omc/team/demo/worktrees/worker-2 (worktree_unmerged)',
      'Its branch omc-team/demo/worker-2 holds that work. Merge it by hand.',
      `Record: ${RECORD}`,
    ].join('\n'));
  });

  it('says the unsaved changes of a dirty kept worktree are only in its folder, and does not send them to the branch', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({
      newWorkerCount: 1,
      keptWorktrees: [{
        worker: 'worker-2',
        path: '/repo/.omc/team/demo/worktrees/worker-2',
        branch: 'omc-team/demo/worker-2',
        reason: 'worktree_dirty',
      }],
    }));

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(printed()).toBe([
      'Released worker-2. The other workers keep running.',
      'Kept its worktree with unsaved work: /repo/.omc/team/demo/worktrees/worker-2 (worktree_dirty)',
      'Its unsaved changes are only in that folder. Commit them there or copy them out.',
      `Record: ${RECORD}`,
    ].join('\n'));
    expect(printed()).not.toContain('holds that work');
  });

  it('keeps terminal controls in a kept worktree path and in a refusal out of the raw output', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce(releaseResult({
      newWorkerCount: 1,
      keptWorktrees: [{
        worker: 'worker-2',
        path: '/repo/\u001b[2J/worktrees/worker-2',
        reason: 'worktree_dirty',
      }],
    }));

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(printed()).not.toContain('\u001b');
    expect(printed()).toContain('/repo/\\x1b[2J/worktrees/worker-2');

    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce({ ok: false, error: 'release_unfinished:worker-2\u001b[2J' });

    await teamCommand(['release', 'demo', 'worker-1']);

    expect(refusals().join('\n')).not.toContain('\u001b');
    expect(refusals().join('\n')).toContain('Release of worker-2\\x1b[2J is unfinished.');
  });

  it('names the stale worker when an unfinished earlier release blocks this one', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce({ ok: false, error: 'release_unfinished:worker-2' });

    await teamCommand(['release', 'demo', 'worker-1']);

    expect(process.exitCode).toBe(1);
    expect(printed()).toBe('');
    expect(refusals()).toEqual(['Release of worker-2 is unfinished. Run: omc team release demo worker-2']);
  });

  it.each([
    ['team_mutation_busy', 'Another change of this team is in progress. Nothing was stopped. Run the same command again in a minute.'],
    ['release_interrupted_after_stop', 'worker-2 is stopped, but its release is not finished. Run the same command again.'],
    ['team_instance_authority_missing', 'worker-2 was not released: team_instance_authority_missing. Run the same command again.'],
  ])('refuses with exit code 1 when scaleDown returns %s', async (code, text) => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockResolvedValueOnce({ ok: false, error: code });

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(refusals()).toEqual([text]);
  });

  it('lists the task a failed release returned before it stopped, with a live worker to take it', async () => {
    releaseMocks.readTeamConfig
      .mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']))
      .mockResolvedValueOnce(teamConfig(['worker-1']));
    releaseMocks.scaleDown.mockResolvedValueOnce({ ok: false, error: 'task_release_failed:5', returnedTaskIds: ['3'] });
    releaseMocks.getWorkerProviderLiveness.mockResolvedValueOnce('alive');

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(refusals()).toEqual([[
      'worker-2 is stopped, but its release is not finished: task_release_failed:5. Run the same command again.',
      'Task 3 has no worker now. Give it to worker-1 with:',
      `  omc team api send-message --input '{"team_name":"demo","from_worker":"leader-fixed","to_worker":"worker-1","body":"Claim task 3 and do it."}' --json`,
    ].join('\n')]);
  });

  it('refuses a sleeping team with the wake command and does not try to release', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce({ ...teamConfig(['worker-1', 'worker-2']), sleep: { phase: 'asleep' } });

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['demo is asleep, so worker-2 was not released. Wake it with: omc team wake demo']);
  });

  it('refuses with the busy text when scaleDown throws it', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2']));
    releaseMocks.scaleDown.mockRejectedValueOnce(new Error('team_mutation_busy'));

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(refusals()).toEqual([
      'Another change of this team is in progress. Nothing was stopped. Run the same command again in a minute.',
    ]);
  });

  it('refuses a team that has no state without releasing anything', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(null);

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['No team state found for demo.']);
  });

  it('refuses a worker that is not in the team and points to the status command', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1']));

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['worker-2 is not in the team. See: omc team status demo']);
  });

  it('refuses a team that is shutting down', async () => {
    releaseMocks.readTeamConfig.mockResolvedValueOnce(teamConfig(['worker-1', 'worker-2'], 'shutting_down'));

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['demo is shutting down.']);
  });

  it('refuses inside a team worker process without reading the team', async () => {
    vi.stubEnv('OMC_TEAM_WORKER', 'demo/worker-1');

    await teamCommand(['release', 'demo', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(releaseMocks.readTeamConfig).not.toHaveBeenCalled();
    expect(releaseMocks.scaleDown).not.toHaveBeenCalled();
    expect(refusals()).toEqual(['A team worker cannot run this command. Ask the leader.']);
  });
});
