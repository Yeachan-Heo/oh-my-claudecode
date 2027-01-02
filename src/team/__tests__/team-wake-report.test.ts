import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { teamCommand } from '../../cli/commands/team.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';
import { beginWakeReport, failWakeReport, readWakeReport, wakeReportPath, type WakeReport } from '../team-wake.js';
import type { TeamConfig, TeamSleepState, WorkerInfo, WorkerParked } from '../types.js';

const teamName = 'report-team';
const INSTANCE = '44444444-4444-4444-8444-444444444444';
const NOW = '2026-12-31T06:00:00.000Z';
const STALE_STARTED = '2026-12-30T08:00:00.000Z';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousApiToken: string | undefined;

const configPath = (): string => absPath(cwd, TeamPaths.config(teamName));

function worker(name: string, index: number, fields: Partial<WorkerInfo> = {}): WorkerInfo {
  return { name, index, role: 'executor', assigned_tasks: [], worker_cli: 'claude', ...fields };
}

function parked(): WorkerParked {
  return {
    pane_id: '%9',
    reason: 'restart',
    interrupted: false,
    parked_at: NOW,
    conversation: { provider: 'claude', session_id: 's-1', transcript_path: null },
  };
}

function config(workers: WorkerInfo[]): TeamConfig {
  return {
    name: teamName,
    instance_id: INSTANCE,
    lifecycle_state: 'active',
    task: 'report test',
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
    sleep: { phase: 'asleep', reason: 'restart', owner: { pid: 999_999, process_started_at: 'linux:1' }, requested_at: NOW, updated_at: NOW },
  };
}

/** Two parked helpers, one of them missing a launch variable, and one helper that is not parked. */
function writeTeam(): void {
  const workers = [
    worker('worker-1', 1, { parked: parked(), launch_env_missing_names: ['API_TOKEN'] }),
    worker('worker-2', 2, { parked: parked() }),
    worker('worker-3', 3),
  ];
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config(workers)));
}

/** A report of an earlier wake that has finished with an error. */
function writeStaleReport(): void {
  mkdirSync(teamStateRoot(cwd, teamName), { recursive: true });
  const stale: WakeReport = {
    schema_version: 1,
    team: teamName,
    reason: 'user',
    started_at: STALE_STARTED,
    finished_at: '2026-12-30T08:01:00.000Z',
    error: 'old failure',
    leader: 'ready',
    attach: 'Attach with: tmux attach -t old',
    owner: { pid: 999_999, process_started_at: 'linux:1' },
    workers: [
      {
        name: 'worker-1',
        outcome: 'resumed',
        reason: null,
        task_id: '3',
        task_subject: 'Old task',
        last_saved: 'old text',
        last_saved_at: NOW,
        missing_env: [],
      },
    ],
  };
  writeFileSync(wakeReportPath(cwd, teamName), JSON.stringify(stale));
}

function readReport(): WakeReport {
  const report = readWakeReport(cwd, teamName);
  if (!report) throw new Error('wake report missing');
  return report;
}

beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-wake-report-')));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousApiToken = process.env.API_TOKEN;
  delete process.env.API_TOKEN;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousApiToken === undefined) delete process.env.API_TOKEN;
  else process.env.API_TOKEN = previousApiToken;
  rmSync(cwd, { recursive: true, force: true });
});

describe('beginWakeReport', () => {
  it('replaces the finished report of an earlier wake with a fresh one in which every parked helper is not attempted', async () => {
    writeTeam();
    writeStaleReport();
    const before = Date.now();

    await beginWakeReport(teamName, cwd, 'restart');

    const report = readReport();
    expect(report.finished_at).toBeNull();
    expect(report.error).toBeNull();
    expect(report.reason).toBe('restart');
    expect(report.leader).toBeNull();
    expect(report.attach).toBeNull();
    expect(Date.parse(report.started_at)).toBeGreaterThanOrEqual(before);
    expect(report.workers).toEqual([
      {
        name: 'worker-1',
        outcome: 'not_attempted',
        reason: null,
        task_id: null,
        task_subject: null,
        last_saved: null,
        last_saved_at: null,
        missing_env: ['API_TOKEN'],
      },
      {
        name: 'worker-2',
        outcome: 'not_attempted',
        reason: null,
        task_id: null,
        task_subject: null,
        last_saved: null,
        last_saved_at: null,
        missing_env: [],
      },
    ]);
  });

  it('does not list a launch variable that this process has set', async () => {
    writeTeam();
    process.env.API_TOKEN = 'set-in-test';

    await beginWakeReport(teamName, cwd, 'restart');

    expect(readReport().workers.map((row) => row.missing_env)).toEqual([[], []]);
  });

  it('lists a launch variable that this process has set to an empty value', async () => {
    writeTeam();
    process.env.API_TOKEN = '';

    await beginWakeReport(teamName, cwd, 'restart');

    expect(readReport().workers[0]?.missing_env).toEqual(['API_TOKEN']);
  });

  it('writes a fresh report when the team has none yet', async () => {
    writeTeam();

    await beginWakeReport(teamName, cwd, 'restart');

    const report = readReport();
    expect(report.team).toBe(teamName);
    expect(report.finished_at).toBeNull();
    expect(report.workers.map((row) => row.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('lists a helper still on its pane after a restart, with no parked record, as not attempted', async () => {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), JSON.stringify(config([
      worker('worker-1', 1, { parked: parked() }),
      worker('worker-2', 2, { pane_id: '%7' }),
      worker('worker-3', 3),
    ])));

    await beginWakeReport(teamName, cwd, 'restart');

    expect(readReport().workers.map((row) => [row.name, row.outcome])).toEqual([
      ['worker-1', 'not_attempted'],
      ['worker-2', 'not_attempted'],
    ]);
  });

  it('names this process as the owner of the wake it begins', async () => {
    writeTeam();

    await beginWakeReport(teamName, cwd, 'restart');

    expect(readReport().owner).toEqual({ pid: process.pid, process_started_at: currentProcessStartIdentity() });
  });

  it('refuses a team that is not active and writes no report', async () => {
    writeTeam();

    await expect(beginWakeReport('absent-team', cwd, 'restart')).rejects.toThrow('team_not_active');
    expect(readWakeReport(cwd, 'absent-team')).toBeNull();
  });
});

describe('failWakeReport', () => {
  it('ends the current report with the error and keeps its helper rows', async () => {
    writeTeam();
    await beginWakeReport(teamName, cwd, 'restart');
    const before = Date.now();

    failWakeReport(teamName, cwd, 'leader_not_resumed');

    const report = readReport();
    expect(report.error).toBe('leader_not_resumed');
    expect(report.finished_at).not.toBeNull();
    expect(Date.parse(report.finished_at ?? '')).toBeGreaterThanOrEqual(before);
    expect(report.reason).toBe('restart');
    expect(report.workers.map((row) => row.outcome)).toEqual(['not_attempted', 'not_attempted']);
  });

  it('throws when there is no report to end', () => {
    writeTeam();

    expect(() => failWakeReport(teamName, cwd, 'leader_not_resumed')).toThrow('wake_report_missing');
  });
});

describe('omc team wake --report while a wake has not claimed the sleep', () => {
  let logs: string[] = [];
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    logs = [];
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = previousExitCode;
  });

  it('waits for a wake whose owner lives, and does not say it stopped', async () => {
    writeTeam();
    await beginWakeReport(teamName, cwd, 'restart');

    await teamCommand(['wake', teamName, '--report', '--wait', '1']);

    expect(logs.some((line) => line.includes('stopped before it finished'))).toBe(false);
    expect(logs.at(-1)).toContain('Still waking');
    expect(process.exitCode).toBe(4);
  });

  it('says the wake stopped when the process that began it is gone', async () => {
    writeTeam();
    const owner: TeamSleepState['owner'] = { pid: 999_999, process_started_at: 'linux:1' };
    const unfinished: WakeReport = {
      schema_version: 1,
      team: teamName,
      reason: 'restart',
      started_at: NOW,
      finished_at: null,
      error: null,
      leader: null,
      attach: null,
      owner,
      workers: [],
    };
    mkdirSync(teamStateRoot(cwd, teamName), { recursive: true });
    writeFileSync(wakeReportPath(cwd, teamName), JSON.stringify(unfinished));

    await teamCommand(['wake', teamName, '--report', '--wait', '1']);

    expect(logs.at(-1)).toBe(`The wake stopped before it finished. Run omc team wake ${teamName} to continue.`);
    expect(process.exitCode).toBe(4);
  });
});
