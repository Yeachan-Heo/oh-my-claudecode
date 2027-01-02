import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertTeamSpawnAllowed, teamCommand } from '../team.js';
import { containerNameFor } from '../../../team/container-launch.js';
import { teamStateRoot } from '../../../team/state-paths.js';
import type { WakeReport } from '../../../team/team-wake.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  readTeamConfig: vi.fn(),
  teamReadConfig: vi.fn(),
  teamReadManifest: vi.fn(),
  listTasks: vi.fn(),
  findActiveTeamsV2: vi.fn(),
  startTeamV2: vi.fn(),
  sleepTeam: vi.fn(),
  wakeTeam: vi.fn(),
  readWakeReport: vi.fn(),
  realignManifestOnMismatch: vi.fn(),
  isProcessIdentityDead: vi.fn(),
  isRuntimeV2Enabled: vi.fn(),
  monitorTeamV2: vi.fn(),
  tmuxExec: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: mocks.spawn };
});

vi.mock('../../tmux-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tmux-utils.js')>();
  return { ...actual, tmuxExec: mocks.tmuxExec };
});

vi.mock('../../../team/monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/monitor.js')>();
  return { ...actual, readTeamConfig: mocks.readTeamConfig };
});

vi.mock('../../../team/team-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-ops.js')>();
  return {
    ...actual,
    teamListTasks: mocks.listTasks,
    teamReadConfig: mocks.teamReadConfig,
    teamReadManifest: mocks.teamReadManifest,
  };
});

vi.mock('../../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/runtime-v2.js')>();
  return {
    ...actual,
    startTeamV2: mocks.startTeamV2,
    findActiveTeamsV2: mocks.findActiveTeamsV2,
    isRuntimeV2Enabled: mocks.isRuntimeV2Enabled,
    monitorTeamV2: mocks.monitorTeamV2,
    describeAutoMergeService: () => undefined,
  };
});

vi.mock('../../../team/team-sleep.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-sleep.js')>();
  return { ...actual, sleepTeam: mocks.sleepTeam };
});

vi.mock('../../../team/team-wake.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-wake.js')>();
  return { ...actual, wakeTeam: mocks.wakeTeam, readWakeReport: mocks.readWakeReport };
});

vi.mock('../../../team/team-relocate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-relocate.js')>();
  return { ...actual, realignManifestOnMismatch: mocks.realignManifestOnMismatch };
});

vi.mock('../../../team/team-owner-epoch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-owner-epoch.js')>();
  return { ...actual, isProcessIdentityDead: mocks.isProcessIdentityDead };
});

vi.mock('../../../team/leader-nudge-guidance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/leader-nudge-guidance.js')>();
  return {
    ...actual,
    buildTeamLeaderGuidanceInput: () => ({}),
    deriveTeamLeaderGuidance: () => ({ nextAction: 'wait', message: 'Nothing to do.' }),
  };
});

vi.mock('../../../team/worker-attention.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/worker-attention.js')>();
  return { ...actual, deriveWorkerAttention: () => [] };
});

vi.mock('../../../team/events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/events.js')>();
  return { ...actual, readTeamEventsByType: async () => [] };
});

vi.mock('../../../team/team-wait.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-wait.js')>();
  return { ...actual, isTeamWaitRunning: async () => false };
});

const INSTANCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
/**
 * Environment the wake, the pane rules and the session lookup read. Each test starts without any of them, and with its home
 * and OMC state in its own temporary folder.
 */
const ISOLATED_ENV = [
  'TMUX',
  'TMUX_PANE',
  'CMUX_SURFACE_ID',
  'CMUX_WORKSPACE_ID',
  'CLAUDE_JOB_DIR',
  'CLAUDE_SESSION_ID',
  'CLAUDECODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
];

let tmp = '';
let logs: string[] = [];
let errors: string[] = [];
let savedEnv: Record<string, string | undefined> = {};

function logPath(): string {
  return join(teamStateRoot(tmp, 'api'), 'wake.log');
}

interface FakeChild extends EventEmitter {
  pid: number;
  unref: () => void;
}

function fakeChild(): FakeChild {
  return Object.assign(new EventEmitter(), { pid: 4242, unref: () => undefined });
}

/** A wake-run that appends `output` to the wake log and exits with `code` after the caller started waiting. */
function exitingWakeRun(code: number, output = ''): () => FakeChild {
  return () => {
    const child = fakeChild();
    setTimeout(() => {
      if (output !== '') appendFileSync(logPath(), output);
      child.emit('exit', code);
    }, 0);
    return child;
  };
}

function config(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: 'api', instance_id: INSTANCE_ID, tmux_session: 'omc-api:0', workers: [], ...overrides };
}

function wakingConfig(): Record<string, unknown> {
  return config({
    sleep: {
      phase: 'waking',
      reason: 'user',
      owner: { pid: 1, process_started_at: 'owner-start' },
      requested_at: '2026-12-31T08:00:00.000Z',
      updated_at: '2026-12-31T08:00:00.000Z',
    },
  });
}

/** A team whose helpers run in containers. Each helper's run passes the names listed for it with `-e`, and no others. */
function containerTeam(passedByHelper: Record<string, string[]>): Record<string, unknown> {
  return config({
    leader_cwd: tmp,
    workers: Object.entries(passedByHelper).map(([name, passed], position) => ({
      name,
      index: position + 1,
      role: 'executor',
      assigned_tasks: [],
      launch_descriptor: {
        schema_version: 1,
        provider: 'claude',
        model: null,
        binary: 'docker',
        args: ['run', '--rm', '--name', containerNameFor('api', name, tmp), ...passed.flatMap((variable) => ['-e', variable]), 'img:1', 'claude'],
      },
    })),
  });
}

function worker(name: string, outcome: WakeReport['workers'][number]['outcome'], extra: Partial<WakeReport['workers'][number]> = {}): WakeReport['workers'][number] {
  return {
    name,
    outcome,
    reason: null,
    task_id: null,
    task_subject: null,
    last_saved: null,
    last_saved_at: null,
    missing_env: [],
    ...extra,
  };
}

function wakeReport(workers: WakeReport['workers'], overrides: Partial<WakeReport> = {}): WakeReport {
  return {
    schema_version: 1,
    team: 'api',
    reason: 'user',
    started_at: '2026-12-31T08:00:00.000Z',
    finished_at: '2026-12-31T08:01:00.000Z',
    error: null,
    leader: null,
    attach: null,
    owner: { pid: 1, process_started_at: 'owner-start' },
    workers,
    ...overrides,
  };
}

/** A report finished on the poll that reads it, so it is never older than the wait. */
function finishedNow(workers: WakeReport['workers'], overrides: Partial<WakeReport> = {}): () => WakeReport {
  return () => wakeReport(workers, { finished_at: new Date().toISOString(), ...overrides });
}

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-sleep-wake-')));
  vi.spyOn(process, 'cwd').mockReturnValue(tmp);
  logs = [];
  errors = [];
  process.exitCode = undefined;
  savedEnv = {};
  for (const name of ISOLATED_ENV) {
    savedEnv[name] = process.env[name];
    delete process.env[name];
  }
  mkdirSync(join(tmp, 'home'));
  process.env.HOME = join(tmp, 'home');
  process.env.USERPROFILE = join(tmp, 'home');
  process.env.OMC_HOME = join(tmp, 'omc-home');
  mkdirSync(teamStateRoot(tmp, 'api'), { recursive: true });
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.readTeamConfig.mockResolvedValue(config());
  mocks.listTasks.mockResolvedValue([]);
  mocks.isProcessIdentityDead.mockReturnValue(false);
  mocks.isRuntimeV2Enabled.mockReturnValue(true);
  mocks.readWakeReport.mockReturnValue(null);
  mocks.spawn.mockImplementation(exitingWakeRun(0));
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  for (const name of ISOLATED_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe('omc team sleep', () => {
  it('prints the asleep state with the tasks kept and the wake command, exit 0', async () => {
    mocks.sleepTeam.mockResolvedValue({
      outcome: 'asleep',
      workers: [
        { name: 'worker-1', stopped: true, resumable: true },
        { name: 'worker-2', stopped: true, resumable: false },
      ],
    });
    mocks.listTasks.mockResolvedValue([{ id: '3', owner: 'worker-1', status: 'in_progress' }]);

    await teamCommand(['sleep', 'api']);

    expect(mocks.sleepTeam).toHaveBeenCalledWith('api', tmp, { instanceId: INSTANCE_ID, reason: 'user' });
    expect(logs[0]).toBe('Team "api" is asleep. Tasks, reports and worktrees are kept.');
    expect(logs.some((line) => line.startsWith('worker-1') && line.includes('task 3 in progress') && line.includes('conversation can be resumed'))).toBe(true);
    expect(logs.some((line) => line.startsWith('worker-2') && line.includes('starts fresh from its last checkpoint'))).toBe(true);
    expect(logs.at(-1)).toBe('Wake it with: omc team wake api');
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the outcome as one JSON object with --json, exit 0', async () => {
    mocks.sleepTeam.mockResolvedValue({ outcome: 'asleep', workers: [{ name: 'worker-1', stopped: true, resumable: true }] });

    await teamCommand(['sleep', 'api', '--json']);

    expect(JSON.parse(logs.join('\n'))).toEqual({
      schema_version: '1.0',
      team: 'api',
      instance_id: INSTANCE_ID,
      outcome: 'asleep',
      reason: null,
      workers: [{ name: 'worker-1', stopped: true, resumable: true }],
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('refuses with the reason on stderr and exit 2', async () => {
    mocks.sleepTeam.mockResolvedValue({ outcome: 'refused', reason: 'already_asleep', workers: [] });

    await teamCommand(['sleep', 'api']);

    expect(errors).toEqual(['Team "api" was not put to sleep: already_asleep.']);
    expect(process.exitCode).toBe(2);
  });

  it('refuses in JSON with exit 2 and names the reason', async () => {
    mocks.sleepTeam.mockResolvedValue({ outcome: 'refused', reason: 'team_mutation_busy', workers: [] });

    await teamCommand(['sleep', 'api', '--json']);

    expect(JSON.parse(logs.join('\n'))).toMatchObject({ outcome: 'refused', reason: 'team_mutation_busy' });
    expect(process.exitCode).toBe(2);
  });

  it('prints the partly-asleep state with the worker that could not be proven stopped and exit 4', async () => {
    mocks.sleepTeam.mockResolvedValue({
      outcome: 'partial',
      workers: [
        { name: 'worker-1', stopped: true, resumable: true },
        { name: 'worker-2', stopped: false, resumable: true },
      ],
    });

    await teamCommand(['sleep', 'api']);

    expect(logs[0]).toBe(
      'Team "api" is only partly asleep. worker-2 could not be proven stopped. Run omc team sleep api again, or omc team wake api.',
    );
    expect(process.exitCode).toBe(4);
  });

  it('prints an unexpected failure as a JSON error object with --json, in the wait shape, exit 1', async () => {
    mocks.sleepTeam.mockRejectedValue(new Error('boom'));

    await teamCommand(['sleep', 'api', '--json']);

    expect(JSON.parse(logs.join('\n'))).toEqual({
      schema_version: '1.0',
      ok: false,
      error: { code: 'sleep_failed', message: 'boom' },
    });
    expect(errors).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('prints an unexpected failure as a plain message without --json, exit 1', async () => {
    mocks.sleepTeam.mockRejectedValue(new Error('boom'));

    await teamCommand(['sleep', 'api']);

    expect(errors).toEqual(['boom']);
    expect(logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

describe('omc team wake', () => {
  it('wake api starts the wake of team api and never starts a new team', async () => {
    await teamCommand(['wake', 'api']);

    expect(mocks.startTeamV2).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(['team', 'wake-run', 'api']),
      expect.objectContaining({ detached: true }),
    );
    const spawnArgs = mocks.spawn.mock.calls[0]?.[1] as string[];
    expect(spawnArgs).not.toContain('--host-pane');
    expect(logs).toEqual(['Team "api" is already awake.']);
    expect(process.exitCode).toBe(0);
  });

  it('starts the wake-run with the caller pane and keeps its env when the pane is its own', async () => {
    process.env.TMUX = '/tmp/tmux-1000/default,1,0';
    process.env.TMUX_PANE = '%7';

    await teamCommand(['wake', 'api']);

    const spawnArgs = mocks.spawn.mock.calls[0]?.[1] as string[];
    expect(spawnArgs.slice(-2)).toEqual(['--host-pane', '%7']);
    const options = mocks.spawn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    expect(options.env.TMUX_PANE).toBe('%7');
  });

  it('starts the wake-run without TMUX, TMUX_PANE or CMUX_SURFACE_ID when the pane is borrowed', async () => {
    process.env.TMUX = '/tmp/tmux-1000/default,1,0';
    process.env.TMUX_PANE = '%7';
    process.env.CMUX_SURFACE_ID = 'surface-1';
    process.env.CLAUDE_JOB_DIR = '/var/tmp/job';

    await teamCommand(['wake', 'api']);

    const spawnArgs = mocks.spawn.mock.calls[0]?.[1] as string[];
    expect(spawnArgs).not.toContain('--host-pane');
    const options = mocks.spawn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    expect(options.env.TMUX).toBeUndefined();
    expect(options.env.TMUX_PANE).toBeUndefined();
    expect(options.env.CMUX_SURFACE_ID).toBeUndefined();
  });

  it('prints the refusal the wake-run wrote to the wake log and exit 2', async () => {
    mocks.spawn.mockImplementation(exitingWakeRun(2, 'Run omc team takeover api first.\n'));

    await teamCommand(['wake', 'api']);

    expect(logs).toEqual(['Run omc team takeover api first.']);
    expect(process.exitCode).toBe(2);
  });

  it('joins a wake already running: no second wake-run, and the report it writes is the one printed', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockReturnValueOnce(wakeReport([worker('worker-1', 'not_attempted')], { finished_at: null }));
    mocks.readWakeReport.mockImplementation(finishedNow([
      worker('worker-1', 'resumed', { task_id: '3', task_subject: 'Add retry' }),
      worker('worker-2', 'not_returned', { reason: 'worker_startup_not_ready' }),
    ]));

    await teamCommand(['wake', 'api']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(logs[0]).toBe('Team "api": 1 of 2 workers are back.');
    expect(logs.some((line) => line.startsWith('worker-1') && line.includes('resumed') && line.includes('task 3 "Add retry"'))).toBe(true);
    expect(logs.at(-1)).toBe('Retry the missing workers with: omc team wake api');
    expect(process.exitCode).toBe(4);
  });

  it('prints the report with a retry hint for the workers not back, exit 4', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockImplementation(finishedNow([
      worker('worker-1', 'resumed', {
        task_id: '3',
        task_subject: 'Add retry',
        last_saved: 'tests pass, docs left',
        last_saved_at: '2026-12-31T13:02:00.000Z',
      }),
      worker('worker-2', 'fresh', { task_id: '5', task_subject: 'Fix login', reason: 'conversation_resume_failed' }),
      worker('worker-3', 'not_returned', { task_id: '6', task_subject: 'Export', reason: 'worker_startup_not_ready' }),
    ]));

    await teamCommand(['wake', 'api']);

    expect(logs[0]).toBe('Team "api": 2 of 3 workers are back.');
    expect(logs.some((line) => line.startsWith('worker-2') && line.includes('fresh start') && line.includes('conversation_resume_failed'))).toBe(true);
    expect(logs.some((line) => line.startsWith('worker-3') && line.includes('NOT BACK') && line.includes('worker_startup_not_ready'))).toBe(true);
    expect(logs.at(-1)).toBe('Retry the missing workers with: omc team wake api');
    expect(process.exitCode).toBe(4);
  });

  it('shows the original cause of a helper beside its reason, and does not repeat a cause that equals the reason', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockImplementation(finishedNow([
      worker('worker-1', 'not_returned', {
        reason: 'worker_process_not_proven_dead',
        cause: 'recovery_request_timeout: worker_startup_evidence_missing_pane_busy',
      }),
      worker('worker-2', 'not_returned', { reason: 'recovery_request_timeout', cause: 'recovery_request_timeout' }),
    ]));

    await teamCommand(['wake', 'api']);

    expect(logs.some((line) => line.startsWith('worker-1') && line.includes('NOT BACK') && line.endsWith('  worker_process_not_proven_dead (recovery_request_timeout: worker_startup_evidence_missing_pane_busy)'))).toBe(true);
    expect(logs.some((line) => line.startsWith('worker-2') && line.endsWith('  recovery_request_timeout'))).toBe(true);
    expect(logs.some((line) => line.includes('recovery_request_timeout (recovery_request_timeout)'))).toBe(false);
  });

  it('prints the same report as one JSON object with --json', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockImplementation(finishedNow([worker('worker-1', 'resumed'), worker('worker-2', 'resumed')]));

    await teamCommand(['wake', 'api', '--json']);

    const parsed = JSON.parse(logs.join('\n')) as { schema_version: string; team: string; code: number; report: WakeReport };
    expect(parsed.schema_version).toBe('1.0');
    expect(parsed.team).toBe('api');
    expect(parsed.code).toBe(0);
    expect(parsed.report.workers.map((entry) => entry.outcome)).toEqual(['resumed', 'resumed']);
    expect(process.exitCode).toBe(0);
  });

  it('prints the error, the leader line and the attach text of the report, exit 2 on an error', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockImplementation(finishedNow([worker('worker-1', 'not_returned', { reason: 'tmux_state_unknown' })], {
      error: 'boom',
      leader: 'waiting',
      attach: 'Attach with: tmux -S /tmp/s attach -t api',
    }));

    await teamCommand(['wake', 'api']);

    expect(logs).toContain('Error: boom');
    expect(logs).toContain('The leader may be waiting for an answer.');
    expect(logs).toContain('Attach with: tmux -S /tmp/s attach -t api');
    expect(process.exitCode).toBe(2);
  });

  it('prints each line of a two-line attach text on its own line, so the attach command can be copied', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    const attachLines = [
      "Attach with: tmux -S '/tmp/tmux-new/default' attach -t 'api:0'",
      'The leader is not running. In that window run: claude --resume session-1',
    ];
    mocks.readWakeReport.mockImplementation(finishedNow([worker('worker-1', 'resumed')], { attach: attachLines.join('\n') }));

    await teamCommand(['wake', 'api']);

    expect(logs).toContain(attachLines[0]);
    expect(logs).toContain(attachLines[1]);
    expect(logs.some((line) => line.includes('\\x0a'))).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  it('leaves out the leader and attach lines when the report has none', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockImplementation(finishedNow([worker('worker-1', 'resumed')]));

    await teamCommand(['wake', 'api']);

    expect(logs.some((line) => line.includes('may be waiting for an answer'))).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  it('prints the still-waking line with the counts when the wait is over, exit 4', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockReturnValue(wakeReport([
      worker('worker-1', 'resumed'),
      worker('worker-2', 'not_attempted'),
    ], { finished_at: null }));

    await teamCommand(['wake', 'api', '--wait', '0']);

    expect(logs).toEqual(['Still waking: 1 of 2 workers done. Run: omc team wake api --report --wait 100']);
    expect(process.exitCode).toBe(4);
  });

  it('--report reads the last report when no wake is running: no wake-run is started', async () => {
    mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed')]));

    await teamCommand(['wake', 'api', '--report']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(logs[0]).toBe('Team "api": 1 of 1 workers are back.');
    expect(process.exitCode).toBe(0);
  });

  it('--report names the launch variables a helper lacks, without values, and keeps the retry line last', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      mocks.readWakeReport.mockReturnValue(wakeReport([
        worker('worker-1', 'not_returned', { missing_env: ['AWS_PROFILE'], missing_env_checked: true }),
        worker('worker-2', 'resumed', { missing_env: ['API_TOKEN', 'OTHER_TOKEN'], missing_env_checked: true }),
      ]));

      await teamCommand(['wake', 'api', '--report']);

      expect(logs).toContain('worker-1 needs AWS_PROFILE.');
      expect(logs).toContain('worker-2 started without API_TOKEN, OTHER_TOKEN.');
      expect(logs).toContain('Run omc team sleep api (this stops every helper), then omc team wake api from a terminal that has AWS_PROFILE, API_TOKEN, OTHER_TOKEN and every other variable your helpers use.');
      expect(logs.at(-1)).toBe('Retry the missing workers with: omc team wake api');
      expect(process.exitCode).toBe(4);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('--report gives one advice line for helpers that lack different variables, naming all of them', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      mocks.readWakeReport.mockReturnValue(wakeReport([
        worker('worker-1', 'not_returned', { missing_env: ['AWS_PROFILE'], missing_env_checked: true }),
        worker('worker-2', 'not_returned', { missing_env: ['API_TOKEN'], missing_env_checked: true }),
      ]));

      await teamCommand(['wake', 'api', '--report']);

      expect(logs.filter((line) => line.includes('from a terminal that has'))).toEqual([
        'Run omc team wake api from a terminal that has AWS_PROFILE, API_TOKEN.',
      ]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('--report says a helper that came back without a reported list may be without the variables this process lacks, with no sleep advice', async () => {
    mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed', { missing_env: ['AWS_PROFILE'] })]));

    await teamCommand(['wake', 'api', '--report']);

    expect(logs).toContain('worker-1 may be without AWS_PROFILE.');
    expect(logs.some((line) => line.includes('terminal') || line.includes('sleep'))).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  it('--report keeps the may-be-without line for a helper that came back without a list, though this terminal has the variable', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    process.env.WAKE_TEST_HELD_VAR = 'held-here';
    try {
      mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed', { missing_env: ['WAKE_TEST_HELD_VAR'] })]));

      await teamCommand(['wake', 'api', '--report']);

      expect(logs).toContain('worker-1 may be without WAKE_TEST_HELD_VAR.');
      expect(logs.some((line) => line.includes('terminal') || line.includes('sleep'))).toBe(false);
      expect(process.exitCode).toBe(0);
    } finally {
      delete process.env.WAKE_TEST_HELD_VAR;
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('--report gives a container helper no terminal advice for a name its run does not pass, but says to add it to OMC_TEAM_CONTAINER_ENV', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      mocks.readTeamConfig.mockResolvedValue(containerTeam({ 'worker-1': [] }));
      mocks.readWakeReport.mockReturnValue(wakeReport([
        worker('worker-1', 'not_returned', { missing_env: ['API_TOKEN'], missing_env_checked: true }),
      ]));

      await teamCommand(['wake', 'api', '--report']);

      expect(logs.some((line) => line.startsWith('Run omc team wake api from a terminal'))).toBe(false);
      expect(logs).toContain(
        'To keep the team\'s tasks, let them finish and read their results before you run omc team shutdown api --force, which stops every helper and removes the team\'s tasks. '
        + 'Then start the team again with API_TOKEN added to OMC_TEAM_CONTAINER_ENV, from a terminal that has API_TOKEN.',
      );
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('--report names in the terminal advice only the variables a container run passes with -e, and gives the rest to OMC_TEAM_CONTAINER_ENV', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      mocks.readTeamConfig.mockResolvedValue(containerTeam({ 'worker-1': ['AWS_PROFILE'] }));
      mocks.readWakeReport.mockReturnValue(wakeReport([
        worker('worker-1', 'not_returned', { missing_env: ['AWS_PROFILE', 'API_TOKEN'], missing_env_checked: true }),
      ]));

      await teamCommand(['wake', 'api', '--report']);

      expect(logs).toContain(
        'To keep the team\'s tasks, let them finish and read their results before you run omc team shutdown api --force, which stops every helper and removes the team\'s tasks. '
        + 'Then start the team again with API_TOKEN added to OMC_TEAM_CONTAINER_ENV, from a terminal that has AWS_PROFILE, API_TOKEN.',
      );
      expect(logs.some((line) => line.startsWith('Run omc team wake api') || line.includes('omc team sleep') || line.startsWith('Retry the missing workers'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('--report says a container helper that came back without a list may be without its variable, and gives that name no advice', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      mocks.readTeamConfig.mockResolvedValue(containerTeam({ 'worker-1': [], 'worker-2': [] }));
      mocks.readWakeReport.mockReturnValue(wakeReport([
        worker('worker-1', 'not_returned', { missing_env: ['OTHER_TOKEN'], missing_env_checked: true }),
        worker('worker-2', 'resumed', { missing_env: ['API_TOKEN'] }),
      ]));

      await teamCommand(['wake', 'api', '--report']);

      expect(logs.filter((line) => line.includes('API_TOKEN'))).toEqual(['worker-2 may be without API_TOKEN.']);
      expect(logs).toContain(
        'To keep the team\'s tasks, let them finish and read their results before you run omc team shutdown api --force, which stops every helper and removes the team\'s tasks. '
        + 'Then start the team again with OTHER_TOKEN added to OMC_TEAM_CONTAINER_ENV, from a terminal that has OTHER_TOKEN.',
      );
      expect(logs.some((line) => line.startsWith('Run omc team wake api from a terminal'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('--report prints no line for a helper whose reported list is empty', async () => {
    mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed', { missing_env: [], missing_env_checked: true })]));

    await teamCommand(['wake', 'api', '--report']);

    expect(logs.some((line) => line.includes('may be without') || line.includes('started without') || line.includes('needs '))).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  it.each(['cmux:ws-1', 'herdr:w1'])('--report names a missing launch variable without advice on the %s provider, which a terminal would not fix', async (session) => {
    mocks.readTeamConfig.mockResolvedValue(config({ tmux_session: session }));
    mocks.readWakeReport.mockReturnValue(wakeReport([
      worker('worker-1', 'not_returned', { missing_env: ['AWS_PROFILE'], missing_env_checked: true }),
      worker('worker-2', 'resumed', { missing_env: ['API_TOKEN'], missing_env_checked: true }),
    ]));

    await teamCommand(['wake', 'api', '--report']);

    expect(logs).toContain('worker-1 needs AWS_PROFILE.');
    expect(logs).toContain('worker-2 started without API_TOKEN.');
    expect(logs.some((line) => line.includes('terminal'))).toBe(false);
  });

  it('--report gives no advice to wake from another terminal on native Windows', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'not_returned', { missing_env: ['AWS_PROFILE'], missing_env_checked: true })]));

      await teamCommand(['wake', 'api', '--report']);

      expect(logs).toContain('worker-1 needs AWS_PROFILE.');
      expect(logs.some((line) => line.includes('terminal'))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('--report with no report says no wake has run, exit 2', async () => {
    mocks.readWakeReport.mockReturnValue(null);

    await teamCommand(['wake', 'api', '--report']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(logs).toEqual(['No wake has run for team "api".']);
    expect(process.exitCode).toBe(2);
  });

  it('rejects a --wait above 100 seconds with the usage line and exit 1, starting nothing', async () => {
    await teamCommand(['wake', 'api', '--wait', '101']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(errors).toEqual(['Usage: omc team wake <team-name> [--wait <seconds>] [--report] [--json]']);
    expect(process.exitCode).toBe(1);
  });

  it('prints a failed report with a helper back as partly done, exit 4', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockImplementation(finishedNow([
      worker('worker-1', 'resumed'),
      worker('worker-2', 'not_returned', { reason: 'tmux_state_unknown' }),
    ], { error: 'boom' }));

    await teamCommand(['wake', 'api']);

    expect(logs).toContain('Error: boom');
    expect(process.exitCode).toBe(4);
  });

  it('does not print a report an earlier wake left while this wait is still on', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed'), worker('worker-2', 'resumed')], {
      started_at: '2000-01-01T00:00:00.000Z',
      finished_at: '2000-01-01T00:01:00.000Z',
    }));

    await teamCommand(['wake', 'api', '--wait', '0', '--json']);

    expect(JSON.parse(logs.join('\n'))).toMatchObject({
      code: 4,
      report: null,
      message: 'Still waking. Run: omc team wake api --report --wait 100',
    });
    expect(process.exitCode).toBe(4);
  });

  it('does not print an earlier report for a wake-run that finds the team already awake', async () => {
    mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed')], {
      started_at: '2000-01-01T00:00:00.000Z',
      finished_at: '2000-01-01T00:01:00.000Z',
    }));

    await teamCommand(['wake', 'api', '--json']);

    expect(JSON.parse(logs.join('\n'))).toMatchObject({ code: 0, report: null, message: 'Team "api" is already awake.' });
    expect(process.exitCode).toBe(0);
  });

  it('a wake-run that dies midway ends the wake with exit 4 and the stop message, not a refusal', async () => {
    mocks.spawn.mockImplementation(() => {
      // The wake-run writes its running report, then dies before it finishes.
      mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed'), worker('worker-2', 'not_attempted')], {
        started_at: new Date().toISOString(),
        finished_at: null,
      }));
      const child = fakeChild();
      setTimeout(() => child.emit('exit', 1), 0);
      return child;
    });

    await teamCommand(['wake', 'api']);

    expect(logs.at(-1)).toBe('The wake stopped before it finished. Run omc team wake api to continue.');
    expect(logs.some((line) => line.includes('could not be woken'))).toBe(false);
    expect(process.exitCode).toBe(4);
  });

  it('a wait on a running wake ends at once with exit 4 when that wake\'s owner dies', async () => {
    mocks.readTeamConfig.mockResolvedValue(wakingConfig());
    mocks.isProcessIdentityDead.mockReturnValueOnce(false).mockReturnValue(true);
    mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed'), worker('worker-2', 'not_attempted')], { finished_at: null }));

    await teamCommand(['wake', 'api']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(logs.at(-1)).toBe('The wake stopped before it finished. Run omc team wake api to continue.');
    expect(process.exitCode).toBe(4);
  });

  it('a second wake whose wake-run answers "already in progress" takes the report of the first wake', async () => {
    // The unfinished report is left by a wake whose owner died, so this wake runs and its wake-run answers "already in progress".
    mocks.isProcessIdentityDead.mockReturnValueOnce(true);
    mocks.spawn.mockImplementation(exitingWakeRun(4));
    mocks.readWakeReport
      .mockReturnValueOnce(wakeReport([worker('worker-1', 'resumed')], {
        started_at: '2000-01-01T00:00:00.000Z',
        finished_at: null,
      }))
      .mockImplementation(finishedNow([
        worker('worker-1', 'resumed'),
        worker('worker-2', 'not_returned', { reason: 'worker_startup_not_ready' }),
      ]));

    await teamCommand(['wake', 'api']);

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(logs[0]).toBe('Team "api": 1 of 2 workers are back.');
    expect(logs.at(-1)).toBe('Retry the missing workers with: omc team wake api');
    expect(logs.some((line) => line.includes('could not be woken'))).toBe(false);
    expect(process.exitCode).toBe(4);
  });

  it('--report on a last report that never finished says the wake stopped, exit 4', async () => {
    mocks.isProcessIdentityDead.mockReturnValue(true);
    mocks.readWakeReport.mockReturnValue(wakeReport([worker('worker-1', 'resumed'), worker('worker-2', 'not_attempted')], { finished_at: null }));

    await teamCommand(['wake', 'api', '--report']);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(logs.at(-1)).toBe('The wake stopped before it finished. Run omc team wake api to continue.');
    expect(process.exitCode).toBe(4);
  });

  it('keeps the cmux surface and workspace for the wake-run of a cmux team that is not borrowed', async () => {
    mocks.readTeamConfig.mockResolvedValue(config({ tmux_session: 'cmux:ws-1' }));
    process.env.CMUX_SURFACE_ID = 'surface-1';
    process.env.CMUX_WORKSPACE_ID = 'ws-1';

    await teamCommand(['wake', 'api']);

    const spawnArgs = mocks.spawn.mock.calls[0]?.[1] as string[];
    expect(spawnArgs).not.toContain('--host-pane');
    const options = mocks.spawn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    expect(options.env.CMUX_SURFACE_ID).toBe('surface-1');
    expect(options.env.CMUX_WORKSPACE_ID).toBe('ws-1');
  });

  it('drops the cmux surface of a cmux team whose pane is borrowed', async () => {
    mocks.readTeamConfig.mockResolvedValue(config({ tmux_session: 'cmux:ws-1' }));
    process.env.CMUX_SURFACE_ID = 'surface-1';
    process.env.CLAUDE_JOB_DIR = '/var/tmp/job';

    await teamCommand(['wake', 'api']);

    const options = mocks.spawn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    expect(options.env.CMUX_SURFACE_ID).toBeUndefined();
  });

  it('drops the cmux surface of a tmux team, as before', async () => {
    process.env.CMUX_SURFACE_ID = 'surface-1';

    await teamCommand(['wake', 'api']);

    const options = mocks.spawn.mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    expect(options.env.CMUX_SURFACE_ID).toBeUndefined();
  });

  it('realigns a manifest that an interrupted rebind left on another server before it reads the team', async () => {
    let realigned = false;
    mocks.realignManifestOnMismatch.mockImplementation(async () => {
      realigned = true;
    });
    mocks.readTeamConfig.mockImplementation(async () => {
      if (!realigned) throw new Error('tmux_server_identity_mismatch');
      return config();
    });

    await teamCommand(['wake', 'api']);

    expect(mocks.realignManifestOnMismatch).toHaveBeenCalledWith('api', tmp);
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
    expect(process.exitCode).toBe(0);
  });

  it('prints an unexpected wake failure as a JSON error object with --json, exit 1', async () => {
    mocks.readTeamConfig.mockRejectedValue(new Error('boom'));

    await teamCommand(['wake', 'api', '--json']);

    expect(JSON.parse(logs.join('\n'))).toEqual({
      schema_version: '1.0',
      ok: false,
      error: { code: 'wake_failed', message: 'boom' },
    });
    expect(errors).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('prints an unexpected wake failure as a plain message without --json, exit 1', async () => {
    mocks.readTeamConfig.mockRejectedValue(new Error('boom'));

    await teamCommand(['wake', 'api']);

    expect(errors).toEqual(['boom']);
    expect(logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });
});

describe('omc team wake-run', () => {
  it('runs the wake without a host pane and prints its message', async () => {
    mocks.wakeTeam.mockResolvedValue({ code: 0, reason: null, message: 'Team "api": 1 of 1 workers are back.', report: null });

    await teamCommand(['wake-run', 'api']);

    expect(mocks.wakeTeam).toHaveBeenCalledWith('api', tmp, {});
    expect(logs).toEqual(['Team "api": 1 of 1 workers are back.']);
    expect(process.exitCode).toBe(0);
  });

  it('passes a host pane to the wake', async () => {
    mocks.wakeTeam.mockResolvedValue({ code: 4, reason: 'wake_in_progress', message: 'Team "api" is still waking.', report: null });

    await teamCommand(['wake-run', 'api', '--host-pane', '%7']);

    expect(mocks.wakeTeam).toHaveBeenCalledWith('api', tmp, { host: { paneId: '%7' } });
    expect(process.exitCode).toBe(4);
  });

  it('passes the socket of the host tmux server with the host pane', async () => {
    process.env.TMUX = '/tmp/tmux-1000/default,4242,0';
    mocks.wakeTeam.mockResolvedValue({ code: 0, reason: null, message: 'Team "api" is awake.', report: null });

    await teamCommand(['wake-run', 'api', '--host-pane', '%7']);

    expect(mocks.wakeTeam).toHaveBeenCalledWith('api', tmp, {
      host: { paneId: '%7', socketPath: '/tmp/tmux-1000/default' },
    });
  });
});

describe('omc team help and reserved names', () => {
  it('lists wake next to sleep and leaves the hidden wake-run out', async () => {
    await teamCommand(['--help']);

    const help = logs.join('\n');
    expect(help).toContain('omc team sleep <team-name> [--json]');
    expect(help).toContain('omc team wake <team-name> [--wait <seconds>] [--report] [--json]');
    expect(help).not.toContain('wake-run');
  });
});

describe('spawn guard with sleeping and partly asleep teams', () => {
  beforeEach(() => {
    mocks.findActiveTeamsV2.mockResolvedValue(['api']);
    mocks.teamReadManifest.mockResolvedValue(null);
  });

  it('allows a new team while the existing team is asleep', async () => {
    mocks.teamReadConfig.mockResolvedValue({ tmux_session: 'omc-api', sleep: { phase: 'asleep' } });

    await expect(assertTeamSpawnAllowed(tmp, {})).resolves.toBeUndefined();
  });

  it('refuses a new team while the existing team is only partly asleep', async () => {
    mocks.teamReadConfig.mockResolvedValue({ tmux_session: 'omc-api', sleep: { phase: 'partial' } });

    await expect(assertTeamSpawnAllowed(tmp, {})).rejects.toThrow('Leader session already owns active team "api"');
  });
});

describe('omc team status with a sleeping team', () => {
  it('prints the sleep phase and marks each parked worker', async () => {
    mocks.monitorTeamV2.mockResolvedValue({
      teamName: 'api',
      phase: 'executing',
      workers: [],
      tasks: { total: 0, pending: 0, blocked: 0, in_progress: 0, completed: 0, failed: 0, items: [] },
    });
    mocks.readTeamConfig.mockResolvedValue(config({
      sleep: { phase: 'asleep', reason: 'user', owner: { pid: 1, process_started_at: 'x' }, requested_at: 'a', updated_at: 'b' },
      workers: [
        {
          name: 'worker-1',
          index: 1,
          parked: { pane_id: '', reason: 'sleep', interrupted: false, parked_at: 'a', conversation: null },
        },
        { name: 'worker-2', index: 2 },
      ],
    }));

    await teamCommand(['status', 'api']);

    expect(logs).toContain('sleep=asleep');
    expect(logs.some((line) => line.startsWith('worker=worker-1') && line.endsWith(' parked=true'))).toBe(true);
    expect(logs.some((line) => line.startsWith('worker=worker-2') && !line.includes('parked=true'))).toBe(true);
  });
});
