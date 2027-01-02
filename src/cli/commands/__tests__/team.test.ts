import { describe, it, expect, afterEach, beforeEach, vi, type MockInstance } from 'vitest';
import { existsSync, realpathSync } from 'fs';
import { mkdtemp, rm, mkdir, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { absPath, TeamPaths } from '../../../team/state-paths.js';
import { isFormerLeaderSession, leaderMovedMessage, takeoverTeam, type TakeoverTeamResult } from '../../../team/team-takeover.js';
import { teamCommand, parseTeamArgs, buildTeamLaunchTasks, resolveAvailableTeamName, resolveTeamFanoutLimit, resolveTeamShutdownTimeoutMs, splitTaskString, assertTeamSpawnAllowed } from '../team.js';
import { executeTeamApiOperation } from '../../../team/api-interop.js';
import { retryTeamTask } from '../../../team/task-retry.js';
import { shutdownTeamV2 } from '../../../team/runtime-v2.js';
import { teamCommandErrorText } from '../../../team/team-command-errors.js';
import { readLocalTeams, type LocalTeam } from '../../../team/local-teams.js';
import { runTeamStartPreflight } from '../../../team/start-preflight.js';
import { readTeamConfig } from '../../../team/monitor.js';
import { scaleDown } from '../../../team/scaling.js';

const autoMergeMocks = vi.hoisted(() => ({
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
  handOffAutoMergeService: vi.fn(),
}));

// Only the three runtime calls the start path makes and the shutdown call are replaced; the rest of the module stays real.
vi.mock('../../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/runtime-v2.js')>();
  return {
    ...actual,
    startTeamV2: autoMergeMocks.startTeamV2,
    monitorTeamV2: autoMergeMocks.monitorTeamV2,
    handOffAutoMergeService: autoMergeMocks.handOffAutoMergeService,
    shutdownTeamV2: vi.fn(),
  };
});

// The retry call is a spy that keeps the real retry; a test replaces one result to check how the command prints it.
vi.mock('../../../team/task-retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/task-retry.js')>();
  return { ...actual, retryTeamTask: vi.fn(actual.retryTeamTask) };
});

// The team listing and the start preflight are spies that keep the real implementation unless a test sets a result for one call.
vi.mock('../../../team/local-teams.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/local-teams.js')>();
  return { ...actual, readLocalTeams: vi.fn(actual.readLocalTeams) };
});

vi.mock('../../../team/start-preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/start-preflight.js')>();
  return { ...actual, runTeamStartPreflight: vi.fn(actual.runTeamStartPreflight) };
});

// The takeover calls are spies that keep the real implementation unless a test sets a result for one call.
vi.mock('../../../team/team-takeover.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/team-takeover.js')>();
  return {
    ...actual,
    takeoverTeam: vi.fn(actual.takeoverTeam),
    isFormerLeaderSession: vi.fn(actual.isFormerLeaderSession),
  };
});

// The release reads the team and runs the scale-down: spies that keep the real implementation unless a test sets a result for one call.
vi.mock('../../../team/monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/monitor.js')>();
  return { ...actual, readTeamConfig: vi.fn(actual.readTeamConfig) };
});

vi.mock('../../../team/scaling.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/scaling.js')>();
  return { ...actual, scaleDown: vi.fn(actual.scaleDown) };
});

/** Helper: capture console.log output during a callback */
async function captureLog(fn: () => Promise<void>): Promise<string[]> {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console.log = originalLog;
  }
  return logs;
}

/** Helper: init minimal team state on disk */
async function initTeamState(teamName: string, wd: string): Promise<void> {
  const base = join(wd, '.omc', 'state', 'team', teamName);
  await mkdir(join(base, 'tasks'), { recursive: true });
  await mkdir(join(base, 'workers', 'worker-1'), { recursive: true });
  await mkdir(join(base, 'mailbox'), { recursive: true });
  await mkdir(join(base, 'events'), { recursive: true });
  await writeFile(join(base, 'config.json'), JSON.stringify({
    name: teamName,
    task: 'test',
    agent_type: 'executor',
    worker_count: 1,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: new Date().toISOString(),
    tmux_session: 'test-session:0',
  }));
}

/** Env the auto-merge start path reads; cleared for each test and restored after it. */
function autoMergeEnvNames(): string[] {
  return [
    'OMC_TEAMS_AUTO_MERGE',
    'OMC_TEAM_WORKER',
    'OMX_TEAM_WORKER',
    'OMC_RUNTIME_V2',
    'OMC_TEAM_PR_FLOW',
    'OMC_TEAM_RESUME_BRANCH',
    ...Object.keys(process.env).filter(name => name.startsWith('OMC_SPEND_CEILING_')),
  ];
}

describe('omc team --auto-merge hand-off', () => {
  const FAKE_RUNTIME = {
    teamName: 'auto-merge-team',
    sessionName: 'auto-merge-session',
    instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    config: { worker_count: 1 },
    startupFailures: [],
  };
  let wd: string;
  let previousCwd: string;
  let previousEnv: Map<string, string | undefined>;
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;

  beforeEach(async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-auto-merge-'));
    execFileSync('git', ['init', '-q'], { cwd: wd, stdio: 'pipe' });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/auto-merge'], { cwd: wd, stdio: 'pipe' });
    previousCwd = process.cwd();
    process.chdir(wd);
    previousEnv = new Map();
    for (const name of autoMergeEnvNames()) {
      previousEnv.set(name, process.env[name]);
      delete process.env[name];
    }
    autoMergeMocks.startTeamV2.mockResolvedValue(FAKE_RUNTIME);
    autoMergeMocks.monitorTeamV2.mockResolvedValue(null);
    autoMergeMocks.handOffAutoMergeService.mockResolvedValue({ ready: true });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    logSpy.mockRestore();
    errorSpy.mockRestore();
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    vi.clearAllMocks();
    await rm(wd, { recursive: true, force: true }).catch(() => {});
    process.exitCode = 0;
  });

  it('hands the auto-merge service off once, with the team name, cwd, and instance id', async () => {
    await teamCommand(['1:claude', 'fix login bug', '--auto-merge']);

    expect(autoMergeMocks.handOffAutoMergeService).toHaveBeenCalledTimes(1);
    expect(autoMergeMocks.handOffAutoMergeService).toHaveBeenCalledWith(
      FAKE_RUNTIME.teamName,
      process.cwd(),
      FAKE_RUNTIME.instanceId,
    );
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('does not hand off the auto-merge service without --auto-merge', async () => {
    await teamCommand(['1:claude', 'fix login bug']);

    expect(autoMergeMocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(autoMergeMocks.handOffAutoMergeService).not.toHaveBeenCalled();
  });
});

describe('team state from a subdirectory of the repository root', () => {
  it('a name occupied at the repository root is not offered when the team is named from a subdirectory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'omc-team-name-anchor-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' });
      const sub = join(root, 'pkg', 'inner');
      await mkdir(sub, { recursive: true });
      await initTeamState('demo', root);
      expect(resolveAvailableTeamName('demo', sub)).toBe('demo-2');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('teamCommand help output', () => {
  it('does not list the hidden remote-exec command', async () => {
    const logs = await captureLog(() => teamCommand(['--help']));
    expect(logs.join('\n')).not.toContain('remote-exec');
  });

  it('says a replaced leader cannot sleep, wake or shut down, and does not promise wake when the server is gone', async () => {
    const logs = await captureLog(() => teamCommand(['--help']));
    expect(logs[0]).toContain('cannot sleep, wake or shut down the team any more');
    expect(logs[0]).not.toContain('cannot start');
    expect(logs[0]).toContain('omc team wake cannot bring the workers back yet');
  });

  it('prints team help for --help', async () => {
    const logs = await captureLog(() => teamCommand(['--help']));
    expect(logs[0]).toContain('omc team api <operation>');
    expect(logs[0]).toContain('--force skips the task-status gate, the graceful waits, and the ownership checks of a worker with no recorded pane or with a pane whose ownership cannot be confirmed; the other cleanup verification still applies.');
    expect(logs[0]).toContain('After a successful shutdown the team\'s state is removed, tasks and messages included, unless the result is preserved.');
    expect(logs[0]).toContain('Unverified worker/provider cleanup preserves worktrees and team state');
    expect(logs[0]).toContain('Errors report the outcome and reason/detail');
    expect(logs[0]).toContain('preserved outcomes name affected workers');
    expect(logs[0]).toContain('Some failures also write details to stderr');
  });

  it('prints team help for help alias', async () => {
    const logs = await captureLog(() => teamCommand(['help']));
    expect(logs[0]).toContain('omc team api <operation>');
  });

  it('lists the release command in team help', async () => {
    const logs = await captureLog(() => teamCommand(['--help']));
    expect(logs[0]).toContain('omc team release <team-name> <worker> [--force]');
  });

  it('says --report waits for the report of a wake that is running', async () => {
    const logs = await captureLog(() => teamCommand(['--help']));
    expect(logs[0]).toContain('--report reads the last report, or waits for the report of a wake that is running');
  });

  it('prints api help for omc team api --help', async () => {
    const logs = await captureLog(() => teamCommand(['api', '--help']));
    expect(logs[0]).toContain('Supported operations');
    expect(logs[0]).toContain('send-message');
    expect(logs[0]).toContain('transition-task-status');
    expect(logs[0]).toContain("<<'OMC_TEXT'");
  });

  it('prints operation-specific help for omc team api <op> --help', async () => {
    const logs = await captureLog(() => teamCommand(['api', 'send-message', '--help']));
    expect(logs[0]).toContain('Usage: omc team api send-message');
    expect(logs[0]).toContain('from_worker');
    expect(logs[0]).toContain('to_worker');
  });

  it('prints operation-specific help for omc team api --help <op>', async () => {
    const logs = await captureLog(() => teamCommand(['api', '--help', 'claim-task']));
    expect(logs[0]).toContain('Usage: omc team api claim-task');
    expect(logs[0]).toContain('expected_version');
  });
});

describe('teamCommand release without a worker', () => {
  afterEach(() => {
    process.exitCode = 0;
  });

  it('exits with code 1 and prints the usage when no worker is named', async () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
    try {
      await teamCommand(['release', 't']);
      expect(process.exitCode).toBe(1);
      expect(errors).toEqual(['Usage: omc team release <team-name> <worker> [--force]']);
    } finally {
      console.error = originalError;
    }
  });
});

describe('teamCommand release refusal text', () => {
  const WORKER_CONFIG = {
    name: 't',
    instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    workers: [{ name: 'worker-1', index: 1 }, { name: 'worker-2', index: 2 }],
  } as never;
  let originalError: typeof console.error;
  let errors: string[];

  beforeEach(() => {
    vi.stubEnv('OMC_TEAM_WORKER', '');
    vi.stubEnv('OMX_TEAM_WORKER', '');
    originalError = console.error;
    errors = [];
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    console.error = originalError;
    process.exitCode = 0;
  });

  it.each([
    ['task_release_failed:3', 'worker-2 is stopped, but its release is not finished: task_release_failed:3. Run the same command again.'],
    ['release_record_failed:worker-2', 'worker-2 is stopped, but its release is not finished: release_record_failed:worker-2. Run the same command again.'],
    ['provider_cleanup_unverified:worker-2', 'worker-2 was not released, and it may still be running: provider_cleanup_unverified:worker-2. Check its pane or the processes named in the warning, then run the same command again.'],
    ['pane_cleanup_failed:worker-2:pane_liveness_unknown', 'worker-2 was not released, and it may still be running: pane_cleanup_failed:worker-2:pane_liveness_unknown. Check its pane or the processes named in the warning, then run the same command again.'],
    ['team_instance_authority_missing', 'worker-2 was not released: team_instance_authority_missing. Run the same command again.'],
  ])('names the state of the worker for %s', async (code, text) => {
    vi.mocked(readTeamConfig).mockResolvedValueOnce(WORKER_CONFIG);
    vi.mocked(scaleDown).mockResolvedValueOnce({ ok: false, error: code } as never);

    await teamCommand(['release', 't', 'worker-2']);

    expect(process.exitCode).toBe(1);
    expect(errors).toEqual([text]);
  });
});

describe('teamCommand api operations', () => {
  let wd: string;
  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousStateDir: string | undefined;

  const isolateFixtureHome = (directory: string) => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = directory;
    process.env.USERPROFILE = directory;
    delete process.env.OMC_STATE_DIR;
  };

  afterEach(async () => {
    if (previousCwd) process.chdir(previousCwd);
    if (wd) await rm(wd, { recursive: true, force: true }).catch(() => {});
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    vi.unstubAllEnvs();
    process.exitCode = 0;
  });

  it('returns JSON error for unknown operation with --json', async () => {
    const logs = await captureLog(async () => {
      process.exitCode = 0;
      await teamCommand(['api', 'unknown-op', '--json']);
    });
    const envelope = JSON.parse(logs[0]);
    expect(envelope.schema_version).toBe('1.0');
    expect(envelope.ok).toBe(false);
    expect(envelope.operation).toBe('unknown');
    expect(envelope.error.code).toBe('invalid_input');
  });

  it('names a known operation in a parse failure, with its help as the next step', async () => {
    // With CLAUDE_PLUGIN_ROOT set and no omc on PATH, the next step would name the plugin bridge instead of omc.
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
    const logs = await captureLog(async () => {
      process.exitCode = 0;
      await teamCommand(['api', 'send-message', '--bogus', '--json']);
    });
    const envelope = JSON.parse(logs[0]);
    expect(envelope.operation).toBe('send-message');
    expect(envelope.error).toEqual({ code: 'invalid_input', message: 'Unknown argument for "omc team api": --bogus' });
    expect(envelope.next).toBe('Run omc team api send-message --help for the required fields and an example.');
    expect(process.exitCode).toBe(1);
  });

  it('prints a parse failure of a known operation on stderr with its help as the next step, and exits 1', async () => {
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', '');
    const errors: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
    try {
      process.exitCode = 0;
      await teamCommand(['api', 'send-message', '--bogus']);
    } finally {
      errorSpy.mockRestore();
    }
    expect(errors).toEqual([
      'Unknown argument for "omc team api": --bogus',
      'next: Run omc team api send-message --help for the required fields and an example.',
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('executes send-message with stable JSON envelope', async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-cli-'));
    isolateFixtureHome(wd);
    previousCwd = process.cwd();
    process.chdir(wd);
    await initTeamState('cli-test', wd);

    const logs = await captureLog(async () => {
      await teamCommand([
        'api', 'send-message',
        '--input', JSON.stringify({
          team_name: 'cli-test',
          from_worker: 'worker-1',
          to_worker: 'leader-fixed',
          body: 'ACK',
        }),
        '--json',
      ]);
    });

    const envelope = JSON.parse(logs[0]);
    expect(envelope.schema_version).toBe('1.0');
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe('omc team api send-message');
    expect(envelope.data.message.body).toBe('ACK');
  });

  it('supports claim-safe lifecycle: create -> claim -> transition', async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-lifecycle-'));
    isolateFixtureHome(wd);
    previousCwd = process.cwd();
    process.chdir(wd);
    await initTeamState('lifecycle', wd);

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));

    try {
      // Create task
      await teamCommand([
        'api', 'create-task',
        '--input', JSON.stringify({
          team_name: 'lifecycle',
          subject: 'Lifecycle task',
          description: 'CLI interop test',
        }),
        '--json',
      ]);
      const created = JSON.parse(logs.at(-1)!);
      expect(created.ok).toBe(true);
      const taskId = created.data.task.id;
      expect(typeof taskId).toBe('string');

      // Claim task
      await teamCommand([
        'api', 'claim-task',
        '--input', JSON.stringify({
          team_name: 'lifecycle',
          task_id: taskId,
          worker: 'worker-1',
        }),
        '--json',
      ]);
      const claimed = JSON.parse(logs.at(-1)!);
      expect(claimed.ok).toBe(true);
      const claimToken = claimed.data.claimToken;
      expect(typeof claimToken).toBe('string');

      // Transition to completed
      await teamCommand([
        'api', 'transition-task-status',
        '--input', JSON.stringify({
          team_name: 'lifecycle',
          task_id: taskId,
          from: 'in_progress',
          to: 'completed',
          claim_token: claimToken,
        }),
        '--json',
      ]);
      const transitioned = JSON.parse(logs.at(-1)!);
      expect(transitioned.ok).toBe(true);
      expect(transitioned.data.task.status).toBe('completed');
    } finally {
      console.log = originalLog;
    }
  });

  it('blocks team start when running inside worker context', async () => {
    const previousWorker = process.env.OMC_TEAM_WORKER;
    const errors: string[] = [];
    const originalError = console.error;
    try {
      console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
      process.env.OMC_TEAM_WORKER = 'demo-team/worker-1';
      const logs = await captureLog(() => teamCommand(['1:executor', 'do work']));
      expect(logs.join('\n')).not.toContain('Usage: omc team');
      expect(errors.join('\n')).toContain('nested_teams_allowed is false');
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = originalError;
      if (previousWorker === undefined) delete process.env.OMC_TEAM_WORKER;
      else process.env.OMC_TEAM_WORKER = previousWorker;
      process.exitCode = 0;
    }
  });

  it('rejects the legacy runtime before creating native team state', async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-cli-v1-rejected-'));
    isolateFixtureHome(wd);
    previousCwd = process.cwd();
    process.chdir(wd);
    const previousRuntimeFlag = process.env.OMC_RUNTIME_V2;
    const errors: string[] = [];
    const originalError = console.error;
    try {
      process.env.OMC_RUNTIME_V2 = '0';
      console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));

      await teamCommand(['1:codex', 'do work']);

      expect(errors.join('\n')).toContain('team_start_unsafe_runtime_v1');
      expect(errors.join('\n')).toContain('OMC_RUNTIME_V2=1');
      expect(existsSync(join(wd, '.omc', 'state', 'team'))).toBe(false);
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = originalError;
      if (previousRuntimeFlag === undefined) delete process.env.OMC_RUNTIME_V2;
      else process.env.OMC_RUNTIME_V2 = previousRuntimeFlag;
      process.exitCode = 0;
    }
  });

  it('reports malformed worker specs without dumping generic team usage', async () => {
    const errors: string[] = [];
    const originalError = console.error;
    try {
      console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
      const logs = await captureLog(() => teamCommand(['1:claude:executor:extra', 'do work']));
      expect(errors.join('\n')).toContain('Invalid worker spec "1:claude:executor:extra"');
      expect(logs.join('\n')).not.toContain('Usage: omc team');
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = originalError;
      process.exitCode = 0;
    }
  });


  it('ignores stale team state without a live tmux session when enforcing leader spawn gate', async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-stale-gate-'));
    isolateFixtureHome(wd);
    const stale = join(wd, '.omc', 'state', 'team', 'stale-team');
    await mkdir(stale, { recursive: true });
    await writeFile(join(stale, 'config.json'), JSON.stringify({
      name: 'stale-team',
      task: 'old launch',
      agent_type: 'claude',
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [] }],
      created_at: new Date().toISOString(),
      tmux_session: 'stale-session:0',
      next_task_id: 1,
    }, null, 2));

    delete process.env.OMC_TEAM_WORKER;
    delete process.env.OMX_TEAM_WORKER;
    await expect(assertTeamSpawnAllowed(wd)).resolves.toBeUndefined();
  });

  it('allows nested team spawn only when parent governance enables it', async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-governance-'));
    isolateFixtureHome(wd);
    previousCwd = process.cwd();
    process.chdir(wd);
    const base = join(wd, '.omc', 'state', 'team', 'demo-team');
    await mkdir(base, { recursive: true });
    await writeFile(join(base, 'manifest.json'), JSON.stringify({
      schema_version: 2,
      name: 'demo-team',
      task: 'test',
      leader: { session_id: 's1', worker_id: 'leader-fixed', role: 'leader' },
      policy: {
        display_mode: 'split_pane',
        worker_launch_mode: 'interactive',
        dispatch_mode: 'hook_preferred_with_fallback',
        dispatch_ack_timeout_ms: 15000,
      },
      governance: {
        delegation_only: true,
        plan_approval_required: false,
        nested_teams_allowed: true,
        one_team_per_leader_session: true,
        cleanup_requires_all_workers_inactive: true,
      },
      permissions_snapshot: {
        approval_mode: 'default',
        sandbox_mode: 'workspace-write',
        network_access: false,
      },
      tmux_session: 'demo-session',
      worker_count: 1,
      workers: [],
      next_task_id: 2,
      created_at: new Date().toISOString(),
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
    }));

    const previousWorker = process.env.OMC_TEAM_WORKER;
    try {
      process.env.OMC_TEAM_WORKER = 'demo-team/worker-1';
      await expect(assertTeamSpawnAllowed(wd, process.env)).resolves.toBeUndefined();
    } finally {
      if (previousWorker === undefined) delete process.env.OMC_TEAM_WORKER;
      else process.env.OMC_TEAM_WORKER = previousWorker;
    }
  });
});

describe('parseTeamArgs explicit task syntax', () => {
  it('accepts a quoted positional task with the configured default workers', () => {
    const parsed = parseTeamArgs(['review auth flow']);

    expect(parsed.task).toBe('review auth flow');
    expect(parsed.workerCount).toBe(3);
    expect(parsed.explicitWorkerSpec).toBe(false);
  });

  it('accepts --task for a single-word task without a worker spec', () => {
    const parsed = parseTeamArgs(['--task', 'list']);

    expect(parsed.task).toBe('list');
    expect(parsed.workerCount).toBe(3);
    expect(parsed.explicitWorkerSpec).toBe(false);
  });

  it('rejects a single bare word without --task or an explicit worker spec', () => {
    expect(() => parseTeamArgs(['unknown-word'])).toThrow(/Usage: omc team/);
  });

  it('joins an unquoted multi-token task without a worker spec', () => {
    const parsed = parseTeamArgs(['fix', 'the', 'login', 'bug']);

    expect(parsed.task).toBe('fix the login bug');
    expect(parsed.workerCount).toBe(3);
    expect(parsed.explicitWorkerSpec).toBe(false);
  });
});

describe('parseTeamArgs comma-separated multi-type specs', () => {

  it('honors N multipliers and duplicate agent entries in comma specs', () => {
    const mixed = parseTeamArgs(['1:claude,2:codex', 'execute fixed plan']);
    expect(mixed.workerCount).toBe(3);
    expect(mixed.agentTypes).toEqual(['claude', 'codex', 'codex']);
    expect(mixed.workerSpecs).toEqual([
      { agentType: 'claude' },
      { agentType: 'codex' },
      { agentType: 'codex' },
    ]);
    expect(mixed.explicitWorkerSpec).toBe(true);

    const duplicate = parseTeamArgs(['1:claude,1:codex,1:codex', 'execute fixed plan']);
    expect(duplicate.workerCount).toBe(3);
    expect(duplicate.agentTypes).toEqual(['claude', 'codex', 'codex']);
    expect(duplicate.workerSpecs).toEqual([
      { agentType: 'claude' },
      { agentType: 'codex' },
      { agentType: 'codex' },
    ]);
  });

  it('does not reduce explicit worker specs to comma-derived subtask count', () => {
    const parsed = parseTeamArgs(['3:codex', '--no-decompose', 'review parser , patch runtime']);
    const decomposition = splitTaskString(parsed.task);
    expect(decomposition.strategy).toBe('conjunction');
    expect(decomposition.subtasks).toHaveLength(2);

    const effective = resolveTeamFanoutLimit(
      parsed.workerCount,
      parsed.agentTypes[0],
      parsed.explicitWorkerSpec ? parsed.workerCount : undefined,
      decomposition,
      parsed.noDecompose,
    );
    expect(effective).toBe(3);

    const tasks = buildTeamLaunchTasks(parsed, decomposition, effective);
    expect(tasks).toHaveLength(3);
    expect(tasks.map((task) => task.owner)).toEqual(['worker-1', 'worker-2', 'worker-3']);
    expect(tasks.map((task) => task.description)).toEqual([
      parsed.task,
      parsed.task,
      parsed.task,
    ]);
  });

  it('rejects explicit pre-authored scope count mismatches instead of dropping scopes', () => {
    const parsed = parseTeamArgs(['2:codex', '1. alpha\n2. beta\n3. gamma']);
    const decomposition = splitTaskString(parsed.task);
    const effective = resolveTeamFanoutLimit(
      parsed.workerCount,
      parsed.agentTypes[0],
      parsed.explicitWorkerSpec ? parsed.workerCount : undefined,
      decomposition,
      parsed.noDecompose,
    );

    expect(() => buildTeamLaunchTasks(parsed, decomposition, effective)).toThrow(
      /scope count \(3\) must match explicit worker count \(2\)/,
    );
  });

  it('does not reject a single explicit worker when prose contains "and"/commas (#3267)', () => {
    const parsed = parseTeamArgs(['1:executor', 'Read plan.md and execute it then commit the result']);
    expect(parsed.workerCount).toBe(1);
    expect(parsed.explicitWorkerSpec).toBe(true);

    const decomposition = splitTaskString(parsed.task);
    // Free-form prose still parses as a conjunction heuristic...
    expect(decomposition.strategy).toBe('conjunction');
    expect(decomposition.subtasks.length).toBeGreaterThan(1);

    const effective = resolveTeamFanoutLimit(
      parsed.workerCount,
      parsed.agentTypes[0],
      parsed.explicitWorkerSpec ? parsed.workerCount : undefined,
      decomposition,
      parsed.noDecompose,
    );
    expect(effective).toBe(1);

    // ...but a conjunction guess must NOT reject the explicit worker spec.
    const tasks = buildTeamLaunchTasks(parsed, decomposition, effective);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].description).toBe(parsed.task);
  });

  it('gives every explicit worker the full prose instead of splitting on conjunctions (#3267)', () => {
    const parsed = parseTeamArgs(['2:codex', 'review the parser and patch the runtime']);
    const decomposition = splitTaskString(parsed.task);
    expect(decomposition.strategy).toBe('conjunction');
    expect(decomposition.subtasks).toHaveLength(2);

    const effective = resolveTeamFanoutLimit(
      parsed.workerCount,
      parsed.agentTypes[0],
      parsed.explicitWorkerSpec ? parsed.workerCount : undefined,
      decomposition,
      parsed.noDecompose,
    );
    expect(effective).toBe(2);

    const tasks = buildTeamLaunchTasks(parsed, decomposition, effective);
    expect(tasks.map((task) => task.description)).toEqual([parsed.task, parsed.task]);
  });

  it('maps pre-authored numbered scopes to explicit workers when counts match', () => {
    const parsed = parseTeamArgs([
      '1:claude,2:codex',
      '1. reviewer validates boundaries\n2. codex patches parser\n3. codex patches runtime',
    ]);
    const decomposition = splitTaskString(parsed.task);
    const effective = resolveTeamFanoutLimit(
      parsed.workerCount,
      parsed.agentTypes[0],
      parsed.explicitWorkerSpec ? parsed.workerCount : undefined,
      decomposition,
    );
    const tasks = buildTeamLaunchTasks(parsed, decomposition, effective);
    expect(tasks).toEqual([
      expect.objectContaining({ owner: 'worker-1', description: 'reviewer validates boundaries' }),
      expect.objectContaining({ owner: 'worker-2', description: 'codex patches parser' }),
      expect.objectContaining({ owner: 'worker-3', description: 'codex patches runtime' }),
    ]);
  });

  it('supports no-decompose mode for fixed pre-authored launch text', () => {
    const parsed = parseTeamArgs(['2:codex', '--no-decompose', '1. do parser\n2. do runtime']);
    const decomposition = splitTaskString(parsed.task);
    expect(decomposition.strategy).toBe('numbered');
    const tasks = buildTeamLaunchTasks(parsed, decomposition, parsed.workerCount);
    expect(tasks.map((task) => task.description)).toEqual([parsed.task, parsed.task]);
  });

  it('does not cap default worker count when no-decompose disables launch splitting', () => {
    const parsed = parseTeamArgs(['--no-decompose', '1. do parser\n2. do runtime']);
    const decomposition = splitTaskString(parsed.task);
    expect(parsed.workerCount).toBe(3);
    expect(parsed.noDecompose).toBe(true);
    expect(decomposition.strategy).toBe('numbered');

    const effective = resolveTeamFanoutLimit(
      parsed.workerCount,
      parsed.agentTypes[0],
      parsed.explicitWorkerSpec ? parsed.workerCount : undefined,
      decomposition,
      parsed.noDecompose,
    );
    expect(effective).toBe(3);

    const tasks = buildTeamLaunchTasks(parsed, decomposition, effective);
    expect(tasks).toHaveLength(3);
    expect(tasks.map((task) => task.description)).toEqual([parsed.task, parsed.task, parsed.task]);
  });

  it('trims slugs after length clipping and suffixes stale launch state', async () => {
    const parsed = parseTeamArgs(['--task', 'abcdefghijklmnopqrstuvwxyz abc task body']);
    expect(parsed.teamName.endsWith('-')).toBe(false);

    const slugWd = await mkdtemp(join(tmpdir(), 'omc-team-slug-'));
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    process.env.HOME = slugWd;
    process.env.USERPROFILE = slugWd;
    await mkdir(join(slugWd, '.omc', 'state', 'team', parsed.teamName), { recursive: true });
    expect(resolveAvailableTeamName(parsed.teamName, slugWd)).toBe(`${parsed.teamName.slice(0, 28).replace(/-$/g, '')}-2`);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    await rm(slugWd, { recursive: true, force: true });
  });

  it('treats role-only shorthand as claude workers plus a shared role', () => {
    const parsed = parseTeamArgs(['2:executor', 'fix the bug']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['claude', 'claude']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'claude', role: 'executor' },
      { agentType: 'claude', role: 'executor' },
    ]);
    expect(parsed.role).toBe('executor');
    expect(parsed.task).toBe('fix the bug');
  });

  it('parses 1:codex,1:gemini into heterogeneous agentTypes', () => {
    const parsed = parseTeamArgs(['1:codex,1:gemini', 'do the task']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['codex', 'gemini']);
    expect(parsed.workerSpecs).toEqual([{ agentType: 'codex' }, { agentType: 'gemini' }]);
    expect(parsed.task).toBe('do the task');
  });

  it('parses 2:claude,1:codex:architect with mixed counts and roles', () => {
    const parsed = parseTeamArgs(['2:claude,1:codex:architect', 'design system']);
    expect(parsed.workerCount).toBe(3);
    expect(parsed.agentTypes).toEqual(['claude', 'claude', 'codex']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'claude' },
      { agentType: 'claude' },
      { agentType: 'codex', role: 'architect' },
    ]);
    expect(parsed.role).toBeUndefined(); // mixed roles -> no single role
    expect(parsed.task).toBe('design system');
  });

  it('sets role when all segments share the same role', () => {
    const parsed = parseTeamArgs(['1:codex:executor,2:gemini:executor', 'run tasks']);
    expect(parsed.workerCount).toBe(3);
    expect(parsed.agentTypes).toEqual(['codex', 'gemini', 'gemini']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'codex', role: 'executor' },
      { agentType: 'gemini', role: 'executor' },
      { agentType: 'gemini', role: 'executor' },
    ]);
    expect(parsed.role).toBe('executor');
  });

  it('supports mixed explicit cli types and role-only shorthand in comma specs', () => {
    const parsed = parseTeamArgs(['1:executor,1:codex:architect', 'run tasks']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['claude', 'codex']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'claude', role: 'executor' },
      { agentType: 'codex', role: 'architect' },
    ]);
    expect(parsed.role).toBeUndefined();
  });

  it('still parses single-type spec 3:codex into uniform agentTypes', () => {
    const parsed = parseTeamArgs(['3:codex', 'fix tests']);
    expect(parsed.workerCount).toBe(3);
    expect(parsed.agentTypes).toEqual(['codex', 'codex', 'codex']);
    expect(parsed.task).toBe('fix tests');
  });

  it('parses single-type spec 3:cursor into uniform agentTypes', () => {
    const parsed = parseTeamArgs(['3:cursor', 'apply implementation']);
    expect(parsed.workerCount).toBe(3);
    expect(parsed.agentTypes).toEqual(['cursor', 'cursor', 'cursor']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'cursor' },
      { agentType: 'cursor' },
      { agentType: 'cursor' },
    ]);
    expect(parsed.task).toBe('apply implementation');
  });

  it('supports cursor in mixed explicit cli specs', () => {
    const parsed = parseTeamArgs(['1:cursor,1:codex', 'compare edits']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['cursor', 'codex']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'cursor' },
      { agentType: 'codex' },
    ]);
    expect(parsed.task).toBe('compare edits');
  });

  it('accepts cursor with non-executor explicit roles (issue #3880)', () => {
    expect(parseTeamArgs(['1:cursor:architect', 'design auth']).workerSpecs).toEqual([
      { agentType: 'cursor', role: 'architect' },
    ]);
    expect(parseTeamArgs(['1:cursor:security-reviewer', 'review auth']).workerSpecs).toEqual([
      { agentType: 'cursor', role: 'security-reviewer' },
    ]);
  });

  it('accepts a mixed cursor-reviewer / codex-critic spec (issue #3880)', () => {
    const parsed = parseTeamArgs(['1:cursor:code-reviewer,1:codex:critic', 'review the change']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['cursor', 'codex']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'cursor', role: 'code-reviewer' },
      { agentType: 'codex', role: 'critic' },
    ]);
  });

  it('parses single-type spec 2:antigravity into uniform agentTypes', () => {
    const parsed = parseTeamArgs(['2:antigravity', 'apply implementation']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['antigravity', 'antigravity']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'antigravity' },
      { agentType: 'antigravity' },
    ]);
    expect(parsed.task).toBe('apply implementation');
  });

  it('supports antigravity in mixed explicit cli specs', () => {
    const parsed = parseTeamArgs(['1:antigravity,1:codex', 'compare edits']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['antigravity', 'codex']);
    expect(parsed.task).toBe('compare edits');
  });

  it('parses antigravity with an explicit executor role', () => {
    const parsed = parseTeamArgs(['1:antigravity:executor', 'apply the implementation']);
    expect(parsed.agentTypes).toEqual(['antigravity']);
  });

  it('uses configured antigravity CLI provider default when supported', () => {
    const parsed = parseTeamArgs(['run all tests'], 'antigravity');
    expect(parsed.agentTypes).toEqual(['antigravity', 'antigravity', 'antigravity']);
  });

  it('defaults to 3 claude workers when no spec is given', () => {
    const parsed = parseTeamArgs(['run all tests']);
    expect(parsed.workerCount).toBe(3);
    expect(parsed.agentTypes).toEqual(['claude', 'claude', 'claude']);
    expect(parsed.task).toBe('run all tests');
  });

  it('uses configured CLI provider default when it is supported', () => {
    const parsed = parseTeamArgs(['run all tests'], 'cursor');
    expect(parsed.agentTypes).toEqual(['cursor', 'cursor', 'cursor']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'cursor' },
      { agentType: 'cursor' },
      { agentType: 'cursor' },
    ]);
  });

  it('falls back to claude when configured defaultAgentType is not a supported CLI provider', () => {
    const parsed = parseTeamArgs(['run all tests'], 'executor');
    expect(parsed.agentTypes).toEqual(['claude', 'claude', 'claude']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'claude' },
      { agentType: 'claude' },
      { agentType: 'claude' },
    ]);
  });

  it('parses single spec with role correctly', () => {
    const parsed = parseTeamArgs(['2:codex:architect', 'design auth']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['codex', 'codex']);
    expect(parsed.workerSpecs).toEqual([
      { agentType: 'codex', role: 'architect' },
      { agentType: 'codex', role: 'architect' },
    ]);
    expect(parsed.role).toBe('architect');
  });


  it('fails loudly when N:agent:role uses an invalid agent type instead of collapsing to claude', () => {
    expect(() => parseTeamArgs(['2:foo:architect', 'design auth'])).toThrow(
      /Invalid agent type "foo" in worker spec/,
    );
  });

  it('rejects invalid agent in a comma-separated three-segment spec', () => {
    expect(() => parseTeamArgs(['1:codex:architect,1:foo:writer', 'do task'])).toThrow(
      /Invalid agent type "foo" in worker spec/,
    );
  });

  it('suggests the role-only shorthand in the invalid-agent error', () => {
    expect(() => parseTeamArgs(['3:reviewer:executor', 'go'])).toThrow(
      /use "3:executor"/,
    );
  });


  it('fails loudly on a malformed worker spec instead of swallowing it into the task', () => {
    expect(() => parseTeamArgs(['2:claude:executor:extra', 'go'])).toThrow(
      /Invalid worker spec "2:claude:executor:extra"/,
    );
    expect(() => parseTeamArgs(['1:codex,bogus', 'go'])).toThrow(
      /Invalid worker spec "1:codex,bogus"/,
    );
  });

  it('does not misread a time-like task prefix as a worker spec', () => {
    const parsed = parseTeamArgs(['12:00 standup notes']);
    expect(parsed.workerCount).toBe(3);
    expect(parsed.agentTypes).toEqual(['claude', 'claude', 'claude']);
    expect(parsed.task).toBe('12:00 standup notes');
  });

  it('supports --json and --new-window flags with comma-separated specs', () => {
    const parsed = parseTeamArgs(['1:codex,1:gemini', '--new-window', '--json', 'compare']);
    expect(parsed.workerCount).toBe(2);
    expect(parsed.agentTypes).toEqual(['codex', 'gemini']);
    expect(parsed.json).toBe(true);
    expect(parsed.newWindow).toBe(true);
    expect(parsed.task).toBe('compare');
  });

  it('throws on total count exceeding maximum', () => {
    expect(() => parseTeamArgs(['15:codex,10:gemini', 'big task'])).toThrow('exceeds maximum');
  });

  it('uses the configured default agent type for a bare count and a role-only spec', () => {
    const bare = parseTeamArgs(['3', 'draft launch plan'], 'codex');
    expect(bare.workerCount).toBe(3);
    expect(bare.agentTypes).toEqual(['codex', 'codex', 'codex']);

    const roleOnly = parseTeamArgs(['2:architect', 'draft launch plan'], 'codex');
    expect(roleOnly.agentTypes).toEqual(['codex', 'codex']);
    expect(roleOnly.role).toBe('architect');
    expect(roleOnly.workerSpecs).toEqual([
      { agentType: 'codex', role: 'architect' },
      { agentType: 'codex', role: 'architect' },
    ]);

    const comma = parseTeamArgs(['1,1:gemini', 'draft launch plan'], 'codex');
    expect(comma.agentTypes).toEqual(['codex', 'gemini']);
  });

  it('keeps an explicit agent type over the configured default', () => {
    const parsed = parseTeamArgs(['2:claude', 'draft launch plan'], 'codex');
    expect(parsed.agentTypes).toEqual(['claude', 'claude']);
  });

  it('keeps claude for a bare count when no default agent type is given', () => {
    const parsed = parseTeamArgs(['2', 'draft launch plan']);
    expect(parsed.agentTypes).toEqual(['claude', 'claude']);
  });
});


describe('buildTeamLaunchTasks per-worker fanout', () => {
  const launchTasks = (args: string[]) => {
    const parsed = parseTeamArgs(args);
    return buildTeamLaunchTasks(parsed, splitTaskString(parsed.task), parsed.workerCount);
  };

  it('labels each subject with its explicit per-worker role', () => {
    expect(launchTasks(['1:codex:architect,1:gemini:writer', 'draft launch plan'])).toEqual([
      {
        subject: 'Worker 1 (architect): draft launch plan',
        description: 'draft launch plan',
        owner: 'worker-1',
        role: 'architect',
      },
      {
        subject: 'Worker 2 (writer): draft launch plan',
        description: 'draft launch plan',
        owner: 'worker-2',
        role: 'writer',
      },
    ]);
  });

  it('gives a narrow role-free task owners and no role or delegation plan', () => {
    expect(launchTasks(['2:codex', 'fix tests'])).toEqual([
      { subject: 'Worker 1: fix tests', description: 'fix tests', owner: 'worker-1' },
      { subject: 'Worker 2: fix tests', description: 'fix tests', owner: 'worker-2' },
    ]);
  });

  it('attaches delegation evidence guard plans for broad tasks', () => {
    const guard = expect.objectContaining({
      mode: 'auto',
      required_parallel_probe: true,
      skip_allowed_reason_required: true,
    });
    expect(launchTasks(['2:codex', 'investigate flaky runtime behavior'])).toEqual([
      expect.objectContaining({
        subject: 'Worker 1: investigate flaky runtime behavior',
        description: 'investigate flaky runtime behavior',
        delegation: guard,
      }),
      expect.objectContaining({
        subject: 'Worker 2: investigate flaky runtime behavior',
        description: 'investigate flaky runtime behavior',
        delegation: guard,
      }),
    ]);
  });
});

describe('omc team takeover output and the replaced leader', () => {
  const OLD_SESSION = 'aaaaaaaa-old-session';
  const TEAM_ENV = ['OMC_TEAM_WORKER', 'OMX_TEAM_WORKER'] as const;
  let wd: string;
  let previousCwd: string;
  let previousEnv: Map<string, string | undefined>;
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;

  beforeEach(async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-takeover-output-'));
    previousCwd = process.cwd();
    process.chdir(wd);
    previousEnv = new Map<string, string | undefined>(TEAM_ENV.map((name) => [name, process.env[name]] as const));
    for (const name of TEAM_ENV) delete process.env[name];
    vi.mocked(takeoverTeam).mockClear();
    vi.mocked(isFormerLeaderSession).mockClear();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    logSpy.mockRestore();
    errorSpy.mockRestore();
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(wd, { recursive: true, force: true }).catch(() => {});
    process.exitCode = 0;
  });

  it('quotes the socket path and the session name in the attach command', async () => {
    vi.mocked(takeoverTeam).mockResolvedValueOnce({
      outcome: 'refused',
      reason: 'tmux_server_mismatch',
      attach_to: { socket_path: '/tmp/my sock/tmux', session: 'my team' },
      moved_panes: [],
      messages: [],
      next_step: null,
    } as unknown as TakeoverTeamResult);

    await teamCommand(['takeover', 'api']);

    expect(errorSpy.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringContaining("tmux -S '/tmp/my sock/tmux' attach -t 'my team'"),
    );
    expect(process.exitCode).toBe(2);
  });

  it('names the panes in this window apart from the panes still outside it', async () => {
    vi.mocked(takeoverTeam).mockResolvedValueOnce({
      outcome: 'panes_moved_partially',
      reason: 'pane_move_failed',
      previous_leader: { session_id: OLD_SESSION, state: 'alive' },
      moved_panes: ['%2'],
      left_panes: ['%3'],
      messages: [],
      next_step: null,
    } as unknown as TakeoverTeamResult);

    await teamCommand(['takeover', 'api']);

    const printed = logSpy.mock.calls.map((call) => String(call[0]));
    expect(printed).toContain('Worker panes in this window: %2. The team still names the former leader.');
    expect(printed).toContain('Worker panes still outside this window: %3.');
    expect(printed.join('\n')).not.toMatch(/outside this window: .*%2/);
    expect(process.exitCode).toBe(4);
  });

  it.each<[string | null, string | null]>([
    ['wake', 'Next: omc team wake api'],
    ['takeover_from_team_server', "Next: run omc team takeover api from a session on the team's tmux server"],
    ['check_tmux_server', "Next: check the team's tmux server first (its state cannot be read), then run omc team wake api"],
    [null, null],
  ])('prints the next step for next_step %s', async (nextStep, line) => {
    vi.mocked(takeoverTeam).mockResolvedValueOnce({
      outcome: 'taken_over',
      previous_leader: { session_id: null, state: 'none' },
      moved_panes: [],
      messages: [],
      next_step: nextStep,
    } as unknown as TakeoverTeamResult);

    await teamCommand(['takeover', 'api']);

    const printed = logSpy.mock.calls.map((call) => String(call[0]));
    if (line === null) {
      expect(printed.some((text) => text.startsWith('Next: '))).toBe(false);
    } else {
      expect(printed).toContain(line);
    }
    expect(process.exitCode).toBe(0);
  });

  it('prints the wake step and no shutdown or --force advice after it', async () => {
    vi.mocked(takeoverTeam).mockResolvedValueOnce({
      outcome: 'taken_over',
      previous_leader: { session_id: null, state: 'none' },
      moved_panes: [],
      messages: [],
      next_step: 'wake',
    } as unknown as TakeoverTeamResult);
    await teamCommand(['takeover', 'api']);

    const printed = logSpy.mock.calls.map((call) => String(call[0]));
    const next = printed.indexOf('Next: omc team wake api');
    expect(next).toBeGreaterThanOrEqual(0);
    expect(printed.slice(next + 1)).toEqual([]);
    expect(printed.join('\n')).not.toContain('shutdown');
    expect(process.exitCode).toBe(0);
  });

  it('names a former leader window that was kept, in the text and in the JSON result', async () => {
    const taken = {
      outcome: 'taken_over',
      previous_leader: { session_id: OLD_SESSION, state: 'alive' },
      moved_panes: ['%2'],
      messages: [],
      next_step: 'wake',
      former_window_kept: 'api-leader',
    };
    vi.mocked(takeoverTeam).mockResolvedValueOnce(taken as unknown as TakeoverTeamResult);
    await teamCommand(['takeover', 'api']);
    expect(logSpy.mock.calls.map((call) => String(call[0]))).toContain('Former leader window kept: api-leader. Close it by hand if nothing else runs in it.');

    vi.mocked(takeoverTeam).mockResolvedValueOnce(taken as unknown as TakeoverTeamResult);
    const logs = await captureLog(() => teamCommand(['takeover', 'api', '--json']));
    expect(JSON.parse(logs[0])).toMatchObject({ outcome: 'taken_over', former_window_kept: 'api-leader' });
  });

  it('gives next_step and its command in the JSON result, and no next_notes', async () => {
    vi.mocked(takeoverTeam).mockResolvedValueOnce({
      outcome: 'taken_over',
      previous_leader: { session_id: null, state: 'none' },
      moved_panes: [],
      messages: [],
      next_step: 'wake',
    } as unknown as TakeoverTeamResult);
    const wake = await captureLog(() => teamCommand(['takeover', 'api', '--json']));
    expect(JSON.parse(wake[0])).toMatchObject({ next_step: 'wake', next: 'omc team wake api' });
    expect(JSON.parse(wake[0])).not.toHaveProperty('next_notes');

    vi.mocked(takeoverTeam).mockResolvedValueOnce({
      outcome: 'taken_over',
      previous_leader: { session_id: null, state: 'none' },
      moved_panes: [],
      messages: [],
      next_step: null,
    } as unknown as TakeoverTeamResult);
    const none = await captureLog(() => teamCommand(['takeover', 'api', '--json']));
    expect(JSON.parse(none[0])).toMatchObject({ next_step: null, next: null });
    expect(JSON.parse(none[0])).not.toHaveProperty('next_notes');
  });

  it('refuses sleep and wake for a replaced session with a JSON error object, and shutdown with text', async () => {
    vi.mocked(isFormerLeaderSession).mockResolvedValueOnce(true);
    const slept = await captureLog(() => teamCommand(['sleep', 'api', '--json']));
    expect(JSON.parse(slept[0])).toEqual({
      schema_version: '1.0',
      ok: false,
      error: { code: 'leader_moved', message: leaderMovedMessage('api') },
    });
    expect(process.exitCode).toBe(2);

    process.exitCode = 0;
    vi.mocked(isFormerLeaderSession).mockResolvedValueOnce(true);
    const woken = await captureLog(() => teamCommand(['wake', 'api', '--json']));
    expect(JSON.parse(woken[0])).toMatchObject({ ok: false, error: { code: 'leader_moved' } });
    expect(process.exitCode).toBe(2);

    process.exitCode = 0;
    vi.mocked(isFormerLeaderSession).mockResolvedValueOnce(true);
    await teamCommand(['shutdown', 'api']);
    expect(errorSpy.mock.calls.map((call) => String(call[0]))).toContain(leaderMovedMessage('api'));
    expect(process.exitCode).toBe(2);
  });

  it('lets a replaced session read the last wake report with wake --report', async () => {
    const logs = await captureLog(() => teamCommand(['wake', 'api', '--report', '--json']));

    expect(isFormerLeaderSession).not.toHaveBeenCalled();
    expect(JSON.parse(logs[0])).toMatchObject({ team: 'api', code: 2, message: 'Team "api" is not active.' });
  });
});

describe('omc team read', () => {
  // A valid team name: validateTeamName needs two or more characters, and the read finds no conversation for any other.
  const READ_TEAM = 'read-team';
  const PARKED_AT = '2026-12-31T10:00:00.000Z';
  const LAUNCH_ATTEMPT_ID = '0123456789abcdef';
  let wd: string;
  let previousCwd: string;
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;
  let logs: string[];
  let errors: string[];

  /** Writes the team config of team `t` with the given workers, where the read finds it. */
  async function writeTeam(workers: Record<string, unknown>[]): Promise<void> {
    const file = absPath(wd, TeamPaths.config(READ_TEAM));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({
      name: READ_TEAM,
      task: 'test',
      agent_type: 'executor',
      worker_count: workers.length,
      workers,
      created_at: PARKED_AT,
      tmux_session: 'test-session:0',
    }));
  }

  beforeEach(async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-read-'));
    previousCwd = process.cwd();
    process.chdir(wd);
    logs = [];
    errors = [];
    logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
    autoMergeMocks.startTeamV2.mockClear();
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = undefined;
    await rm(wd, { recursive: true, force: true }).catch(() => {});
  });

  it('exits 1 and lists the workers when the named worker is not in the team, without starting a team', async () => {
    await writeTeam([{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], worker_cli: 'claude' }]);

    await teamCommand(['read', READ_TEAM, 'nope']);

    expect(errors).toEqual([`No worker named nope in team ${READ_TEAM}. Workers: worker-1`]);
    expect(process.exitCode).toBe(1);
    expect(autoMergeMocks.startTeamV2).not.toHaveBeenCalled();
  });

  /** Records a Claude conversation for worker-1 whose transcript holds one answer of `text`. */
  async function recordAnswer(text: string): Promise<void> {
    const transcript = join(wd, 'claude.jsonl');
    await writeFile(transcript, `${JSON.stringify({
      type: 'assistant',
      timestamp: PARKED_AT,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })}\n`);
    const record = absPath(wd, `${TeamPaths.workerDir(READ_TEAM, 'worker-1')}/provider-session.json`);
    await mkdir(dirname(record), { recursive: true });
    await writeFile(record, JSON.stringify({
      schema_version: 1,
      provider: 'claude',
      session_id: 'claude-s1',
      transcript_path: transcript,
      cwd: wd,
      launch_attempt_id: LAUNCH_ATTEMPT_ID,
      host_pid: null,
      source: 'hook',
      recorded_at: PARKED_AT,
    }));
  }

  it('keeps the line breaks and tabs of an answer in --json, and indents its further lines in the text output', async () => {
    await writeTeam([{
      name: 'worker-1',
      index: 1,
      role: 'executor',
      assigned_tasks: [],
      worker_cli: 'claude',
      launch_attempt_id: LAUNCH_ATTEMPT_ID,
    }]);
    await recordAnswer('line one\nline two\tTabbed');

    await teamCommand(['read', READ_TEAM, 'worker-1', '--json']);
    const json = JSON.parse(logs[0] ?? '') as { entries: Array<{ text: string }> };
    expect(json.entries.map((entry) => entry.text)).toEqual(['line one\nline two\tTabbed']);

    logs = [];
    await teamCommand(['read', READ_TEAM, 'worker-1']);
    expect(logs[1]).toMatch(/ answer {2}line one$/);
    expect(logs[2]).toBe(`${' '.repeat(14)}line two\\x09Tabbed`);
  });

  it('keeps a CRLF line break of an answer whole in --json', async () => {
    await writeTeam([{
      name: 'worker-1',
      index: 1,
      role: 'executor',
      assigned_tasks: [],
      worker_cli: 'claude',
      launch_attempt_id: LAUNCH_ATTEMPT_ID,
    }]);
    await recordAnswer('first\r\nsecond');

    await teamCommand(['read', READ_TEAM, 'worker-1', '--json']);
    const json = JSON.parse(logs[0] ?? '') as { entries: Array<{ text: string }> };
    expect(json.entries.map((entry) => entry.text)).toEqual(['first\r\nsecond']);
  });

  it('says a sleeping worker is asleep, then that no conversation is recorded, and exits 1', async () => {
    await writeTeam([{
      name: 'worker-1',
      index: 1,
      role: 'executor',
      assigned_tasks: [],
      worker_cli: 'claude',
      parked: { pane_id: '%9', reason: 'sleep', interrupted: false, parked_at: PARKED_AT, conversation: null },
    }]);

    await teamCommand(['read', READ_TEAM, 'worker-1']);

    expect(logs).toEqual([`worker-1 is asleep. Wake it: omc team wake ${READ_TEAM}`, 'No conversation is recorded.']);
    expect(process.exitCode).toBe(1);
    expect(autoMergeMocks.startTeamV2).not.toHaveBeenCalled();
  });
});

describe('omc team retry', () => {
  const RETRY_TEAM = 'retry-team';
  const RETRY_USAGE = 'Usage: omc team retry <team-name> <task-id> [--worker <name>] [--model <id>] [--effort <level>] [--override "<reason>"]';
  let wd: string;
  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousOmcWorker: string | undefined;
  let previousOmxWorker: string | undefined;
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;
  let logs: string[];
  let errors: string[];

  /** Creates a task through the team API; returns its id. */
  async function createTask(): Promise<string> {
    const envelope = await executeTeamApiOperation('create-task', { team_name: RETRY_TEAM, subject: 'Retry task', description: 'Fails once' }, wd);
    if (!envelope.ok) throw new Error(envelope.error.message);
    return (envelope.data.task as { id: string }).id;
  }

  /** Claims a task for worker-1 through the team API. */
  async function claimTask(taskId: string): Promise<void> {
    const envelope = await executeTeamApiOperation('claim-task', { team_name: RETRY_TEAM, task_id: taskId, worker: 'worker-1' }, wd);
    if (!envelope.ok) throw new Error(envelope.error.message);
  }

  beforeEach(async () => {
    wd = await mkdtemp(join(tmpdir(), 'omc-team-retry-'));
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousOmcWorker = process.env.OMC_TEAM_WORKER;
    previousOmxWorker = process.env.OMX_TEAM_WORKER;
    delete process.env.OMC_TEAM_WORKER;
    delete process.env.OMX_TEAM_WORKER;
    process.env.HOME = wd;
    process.env.USERPROFILE = wd;
    process.chdir(wd);
    logs = [];
    errors = [];
    logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
    errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
    autoMergeMocks.startTeamV2.mockClear();
    vi.mocked(retryTeamTask).mockClear();
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    logSpy.mockRestore();
    errorSpy.mockRestore();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousOmcWorker === undefined) delete process.env.OMC_TEAM_WORKER;
    else process.env.OMC_TEAM_WORKER = previousOmcWorker;
    if (previousOmxWorker === undefined) delete process.env.OMX_TEAM_WORKER;
    else process.env.OMX_TEAM_WORKER = previousOmxWorker;
    process.exitCode = undefined;
    await rm(wd, { recursive: true, force: true }).catch(() => {});
  });

  it.each<[string, string[]]>([
    ['no arguments', ['retry']],
    ['no task number', ['retry', RETRY_TEAM]],
    ['a task number that is not digits', ['retry', RETRY_TEAM, 'one']],
    ['an extra positional argument', ['retry', RETRY_TEAM, '1', 'extra']],
    ['a flag without a value', ['retry', RETRY_TEAM, '1', '--effort']],
    ['a flag whose value is another flag', ['retry', RETRY_TEAM, '1', '--worker', '--model', 'x']],
    ['an unknown flag', ['retry', RETRY_TEAM, '1', '--force']],
  ])('prints usage, exits 1 and starts no team for %s', async (_label, args) => {
    await teamCommand(args);

    expect(errors).toEqual([RETRY_USAGE]);
    expect(process.exitCode).toBe(1);
    expect(autoMergeMocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('prints the no-state text and exits 1 when the team does not exist', async () => {
    await teamCommand(['retry', 'nope', '1']);

    expect(errors).toEqual(['No team state found for nope.']);
    expect(process.exitCode).toBe(1);
    expect(autoMergeMocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('prints the task-not-found text for a task number the team does not have', async () => {
    await initTeamState(RETRY_TEAM, wd);

    await teamCommand(['retry', RETRY_TEAM, '9']);

    expect(errors).toEqual(['Task 9 does not exist in retry-team.']);
    expect(process.exitCode).toBe(1);
  });

  it('prints the status of a task that is not failed and exits 1', async () => {
    await initTeamState(RETRY_TEAM, wd);
    const taskId = await createTask();
    await claimTask(taskId);

    await teamCommand(['retry', RETRY_TEAM, taskId]);

    expect(errors).toEqual([`Task ${taskId} is in_progress. Only a failed task can be retried.`]);
    expect(process.exitCode).toBe(1);
  });

  it('names the worker and points to --worker when --worker is not in the team', async () => {
    await initTeamState(RETRY_TEAM, wd);
    const taskId = await createTask();

    await teamCommand(['retry', RETRY_TEAM, taskId, '--worker', 'worker-9']);

    expect(errors).toEqual(['worker-9 is no longer in the team. Pass --worker <name>.']);
    expect(process.exitCode).toBe(1);
  });

  it('passes every flag to the retry and prints the new attempt with its model', async () => {
    vi.mocked(retryTeamTask).mockResolvedValueOnce({ ok: true, taskId: '2', worker: 'worker-1', attempt: 3, model: 'gpt-5.5' });

    await teamCommand(['retry', RETRY_TEAM, '2', '--worker', 'worker-1', '--model', 'gpt-5.5', '--effort', 'high', '--override', 'the cause is fixed']);

    expect(retryTeamTask).toHaveBeenCalledWith({
      teamName: RETRY_TEAM,
      cwd: process.cwd(),
      taskId: '2',
      worker: 'worker-1',
      model: 'gpt-5.5',
      reasoningEffort: 'high',
      overrideReason: 'the cause is fixed',
    });
    expect(logs).toEqual(['Task 2 is running again on worker-1 (attempt 3, model gpt-5.5).']);
    expect(process.exitCode).toBeUndefined();
  });

  it('omits the model from the success line when the worker runs with its default model', async () => {
    vi.mocked(retryTeamTask).mockResolvedValueOnce({ ok: true, taskId: '2', worker: 'worker-1', attempt: 2, model: null });

    await teamCommand(['retry', RETRY_TEAM, '2']);

    expect(logs).toEqual(['Task 2 is running again on worker-1 (attempt 2).']);
  });

  it('prints the refusal text of a retry that the team refused and exits 1', async () => {
    vi.mocked(retryTeamTask).mockResolvedValueOnce({
      ok: false,
      error: 'worker_busy',
      context: { team: RETRY_TEAM, worker: 'worker-1', task: '5' },
    });

    await teamCommand(['retry', RETRY_TEAM, '2']);

    expect(errors).toEqual([
      `worker-1 is working on task 5. Wait for it or pass --worker <name>. If worker-1 is stopped, run: omc team api recover-worker --input '{"team_name":"retry-team","worker":"worker-1"}' --json`,
    ]);
    expect(logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('gives a recovery command in worker_stopped_with_task that the team API accepts', async () => {
    const text = teamCommandErrorText('worker_stopped_with_task', { team: RETRY_TEAM, worker: 'worker-1', task: '5', code: 'spawn_failed' });
    const input = /--input '([^']+)'/.exec(text)?.[1];
    expect(input).toBeDefined();

    const envelope = await executeTeamApiOperation('recover-worker', JSON.parse(input!) as Record<string, unknown>, wd);

    expect(envelope.ok ? undefined : envelope.error.code).not.toBe('invalid_input');
  });

  it('rejects unknown retry-task fields as invalid input, as recover-worker does', async () => {
    const envelope = await executeTeamApiOperation('retry-task', { team_name: RETRY_TEAM, task_id: '1', force: true }, wd);

    expect(envelope).toEqual({
      ok: false,
      operation: 'retry-task',
      error: { code: 'invalid_input', message: 'retry-task received unsupported fields: force' },
    });
  });

  it('reports a refused retry-task with the same text as the command', async () => {
    await initTeamState(RETRY_TEAM, wd);

    const envelope = await executeTeamApiOperation('retry-task', { team_name: RETRY_TEAM, task_id: '9' }, wd);

    expect(envelope).toEqual({
      ok: false,
      operation: 'retry-task',
      error: { code: 'task_not_found', message: 'Task 9 does not exist in retry-team.' },
    });
  });

  it('lists retry-task in the API help and shows its fields', async () => {
    await teamCommand(['api', '--help']);
    expect(logs.join('\n')).toContain('retry-task');

    logs.length = 0;
    await teamCommand(['api', 'retry-task', '--help']);
    expect(logs[0]).toContain('Usage: omc team api retry-task');
    expect(logs[0]).toContain('override_reason');
  });
});

describe('resolveTeamShutdownTimeoutMs', () => {
  it('takes the flag over the config value, and the config value when there is no flag', () => {
    expect(resolveTeamShutdownTimeoutMs('7000', 5000)).toStrictEqual({ timeoutMs: 7000 });
    expect(resolveTeamShutdownTimeoutMs(undefined, 5000)).toStrictEqual({ timeoutMs: 5000 });
  });

  it('takes 30000 when neither the flag nor the key is set', () => {
    expect(resolveTeamShutdownTimeoutMs(undefined, undefined)).toStrictEqual({ timeoutMs: 30_000 });
  });

  it.each([0, 600_001, 2.5, '5000', null])('keeps 30000 and warns for the invalid config value %j', (value) => {
    const resolved = resolveTeamShutdownTimeoutMs(undefined, value);
    expect(resolved.timeoutMs).toBe(30_000);
    expect(resolved.warning).toContain('team.ops.shutdownTimeoutMs: invalid value');
  });

  it.each(['0', '600001', 'soon', '-5'])('keeps 30000 and warns for the invalid flag %j', (value) => {
    const resolved = resolveTeamShutdownTimeoutMs(value, 5000);
    expect(resolved.timeoutMs).toBe(30_000);
    expect(resolved.warning).toContain('--timeout-ms: invalid value');
  });
});

describe('omc team shutdown graceful wait', () => {
  const SHUTDOWN_TEAM = 'shutdown-team';
  const INSTANCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let cwd: string;
  let xdg: string;
  let errorSpy: MockInstance<typeof console.error>;

  /** Writes the user config that loadConfig reads from XDG_CONFIG_HOME. */
  async function writeUserConfig(config: Record<string, unknown>): Promise<void> {
    await mkdir(join(xdg, 'claude-omc'), { recursive: true });
    await writeFile(join(xdg, 'claude-omc', 'config.jsonc'), JSON.stringify(config));
  }

  /** Runs `omc team shutdown` with the given arguments after the team name, and returns the wait it passed to the shutdown. */
  async function shutdownTimeoutOf(args: string[]): Promise<number | undefined> {
    vi.mocked(shutdownTeamV2).mockClear();
    vi.mocked(readTeamConfig).mockResolvedValueOnce({ name: SHUTDOWN_TEAM, instance_id: INSTANCE_ID, workers: [] } as never);
    vi.mocked(shutdownTeamV2).mockResolvedValueOnce({ outcome: 'cleaned' } as never);
    await teamCommand(['shutdown', ...args]);
    expect(shutdownTeamV2).toHaveBeenCalledTimes(1);
    return vi.mocked(shutdownTeamV2).mock.calls[0][2]?.timeoutMs;
  }

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-team-shutdown-cwd-')));
    xdg = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-team-shutdown-xdg-')));
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
    vi.stubEnv('CLAUDE_SESSION_ID', '');
    vi.stubEnv('CLAUDECODE_SESSION_ID', '');
    vi.stubEnv('XDG_CONFIG_HOME', xdg);
    vi.stubEnv('OMC_STATE_DIR', realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-team-shutdown-state-'))));
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.mocked(shutdownTeamV2).mockClear();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(cwd, { recursive: true, force: true });
    await rm(xdg, { recursive: true, force: true });
    process.exitCode = 0;
  });

  it('waits for team.ops.shutdownTimeoutMs when no flag is given', async () => {
    await writeUserConfig({ team: { ops: { shutdownTimeoutMs: 5000 } } });
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM])).toBe(5000);
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('shutdownTimeoutMs'));
  });

  it('lets --timeout-ms win over the config file, before or after the team name', async () => {
    await writeUserConfig({ team: { ops: { shutdownTimeoutMs: 5000 } } });
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM, '--timeout-ms', '7000'])).toBe(7000);
    expect(await shutdownTimeoutOf(['--timeout-ms', '7000', SHUTDOWN_TEAM])).toBe(7000);
  });

  it('reads --timeout-ms=<ms> the same as the form with a space', async () => {
    await writeUserConfig({ team: { ops: { shutdownTimeoutMs: 5000 } } });
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM, '--timeout-ms=7000'])).toBe(7000);
    expect(await shutdownTimeoutOf(['--timeout-ms=7000', SHUTDOWN_TEAM])).toBe(7000);
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM, '--timeout-ms=soon'])).toBe(30_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--timeout-ms: invalid value "soon"'));
  });

  it('does not read the config when --timeout-ms is given, so a config that does not load does not block', async () => {
    await writeUserConfig({ autopilot: { execution: 'no-such-backend' } });
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM, '--timeout-ms', '7000'])).toBe(7000);
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('did not load'));
  });

  it('waits 30000 and warns when the config does not load and no flag is given', async () => {
    await writeUserConfig({ autopilot: { execution: 'no-such-backend' } });
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM])).toBe(30_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('The user config did not load'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('autopilot.execution'));
    expect(process.exitCode).toBe(0);
  });

  it('keeps 30000 when neither the flag nor the key is set', async () => {
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM])).toBe(30_000);
  });

  it.each([0, 600_001, 2.5, '5000', null])('keeps 30000 and warns for the invalid config value %j', async (value) => {
    await writeUserConfig({ team: { ops: { shutdownTimeoutMs: value } } });
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM])).toBe(30_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('team.ops.shutdownTimeoutMs: invalid value'));
  });

  it('keeps 30000 and warns for an invalid flag, even when the config value is valid', async () => {
    await writeUserConfig({ team: { ops: { shutdownTimeoutMs: 5000 } } });
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM, '--timeout-ms', 'soon'])).toBe(30_000);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('--timeout-ms: invalid value "soon"'));
  });

  it('waits for no time with --force, and refuses --timeout-ms with it before any shutdown', async () => {
    await writeUserConfig({ team: { ops: { shutdownTimeoutMs: 5000 } } });
    expect(await shutdownTimeoutOf([SHUTDOWN_TEAM, '--force'])).toBe(0);

    vi.mocked(shutdownTeamV2).mockClear();
    await expect(teamCommand(['shutdown', SHUTDOWN_TEAM, '--force', '--timeout-ms', '7000'])).rejects.toThrow(
      '--timeout-ms cannot be combined with --force',
    );
    await expect(teamCommand(['shutdown', SHUTDOWN_TEAM, '--force', '--timeout-ms=7000'])).rejects.toThrow(
      '--timeout-ms cannot be combined with --force',
    );
    expect(shutdownTeamV2).not.toHaveBeenCalled();
  });
});

describe('omc team reserved subcommands', () => {
  let wd: string;
  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousRuntimeV2: string | undefined;
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;
  let errors: string[];

  beforeEach(async () => {
    wd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-team-reserved-')));
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousRuntimeV2 = process.env.OMC_RUNTIME_V2;
    delete process.env.OMC_RUNTIME_V2;
    process.env.HOME = wd;
    process.env.USERPROFILE = wd;
    process.chdir(wd);
    errors = [];
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
    autoMergeMocks.startTeamV2.mockClear();
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    logSpy.mockRestore();
    errorSpy.mockRestore();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousRuntimeV2 === undefined) delete process.env.OMC_RUNTIME_V2;
    else process.env.OMC_RUNTIME_V2 = previousRuntimeV2;
    process.exitCode = undefined;
    await rm(wd, { recursive: true, force: true }).catch(() => {});
  });

  it('prints the usage and exits 1 for remote-exec with no directory, and starts no team', async () => {
    await teamCommand(['remote-exec']);

    expect(errors).toEqual(['Usage: omc team remote-exec <worker home>']);
    expect(process.exitCode).toBe(1);
    expect(autoMergeMocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('prints the usage and exits 1 for remote-exec with an argument after the directory, and starts no team', async () => {
    await teamCommand(['remote-exec', '/x', '--json']);

    expect(errors).toEqual(['Usage: omc team remote-exec <worker home>']);
    expect(process.exitCode).toBe(1);
    expect(autoMergeMocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('refuses a directory that is not a remote worker home, exits 1, and starts no team', async () => {
    await teamCommand(['remote-exec', '/x']);

    expect(errors).toEqual(['remote-exec needs the home of a remote worker: <root>/remote-workers/<worker_id>']);
    expect(process.exitCode).toBe(1);
    expect(autoMergeMocks.startTeamV2).not.toHaveBeenCalled();
  });

  it.each<[string, string[]]>([
    ['a task that mentions remote-exec after its first word', ['fix', 'remote-exec', 'bug']],
    ['a task whose first word starts with remote-exec', ['remote-exec is broken']],
  ])('does not refuse %s as a reserved subcommand', async (_label, args) => {
    await teamCommand(args);

    expect(errors.join('\n')).not.toContain('Unsupported team command');
  });

  it.each<[string, string[], string]>([
    ['a flag before show', ['--json', 'show', 'demo-team'], 'show'],
    ['a flag before api', ['--json', 'api', 'list-tasks'], 'api'],
    ['a flag before a reserved word', ['--json', 'resume'], 'resume'],
  ])('refuses %s, exits 1 and starts no team', async (_label, args, word) => {
    await teamCommand(args);

    expect(errors).toEqual([`Put "${word}" first and its flags after it, for example: omc team ${word} <team-name> [--json]`]);
    expect(process.exitCode).toBe(1);
    expect(autoMergeMocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('does not refuse a --task value that names a subcommand', async () => {
    await teamCommand(['--task', 'show']);

    expect(errors.join('\n')).not.toContain('Put "show" first');
  });
});

describe('omc team show from a subdirectory of the project', () => {
  let root: string;
  let previousCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    root = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-team-show-root-')));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' });
    await mkdir(join(root, 'packages', 'app'), { recursive: true });
    previousCwd = process.cwd();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.chdir(join(root, 'packages', 'app'));
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  it('shows an open team started at the repository root as open here, from a subdirectory of it', async () => {
    const team = {
      instance_id: null,
      team_name: 'show-team',
      cwd: root,
      team_state_root: join(root, '.omc'),
      created_at: '2026-01-01T00:00:00.000Z',
      config: { worker_count: 1 },
    } as unknown as LocalTeam;
    vi.mocked(readLocalTeams).mockResolvedValueOnce({ teams: [team], unreadable: [] });

    const logs = await captureLog(() => teamCommand(['show', 'show-team']));

    expect(logs).toEqual(['The team is still open: omc team status show-team']);
  });
});

describe('omc team start with the preflight check, in --json output', () => {
  const FAKE_RUNTIME = {
    teamName: 'preflight-team',
    sessionName: 'preflight-session',
    instanceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    config: { worker_count: 1 },
    startupFailures: [],
  };
  const WARNING = { level: 'warning' as const, code: 'agent_cli_updating', message: 'an update is available', fix: 'Update it later.' };
  const ENV_NAMES = ['HOME', 'USERPROFILE', 'OMC_TEAM_PREFLIGHT', 'OMC_TEAM_PREFLIGHT_SKIP', ...autoMergeEnvNames()];
  let wd: string;
  let previousCwd: string;
  let previousEnv: Map<string, string | undefined>;
  let errorSpy: MockInstance<typeof console.error>;

  beforeEach(async () => {
    wd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-team-preflight-')));
    execFileSync('git', ['init', '-q'], { cwd: wd, stdio: 'pipe' });
    previousCwd = process.cwd();
    process.chdir(wd);
    previousEnv = new Map(ENV_NAMES.map((name) => [name, process.env[name]]));
    for (const name of ENV_NAMES) delete process.env[name];
    process.env.HOME = wd;
    process.env.USERPROFILE = wd;
    process.env.OMC_TEAM_PREFLIGHT = '1';
    autoMergeMocks.startTeamV2.mockResolvedValue(FAKE_RUNTIME);
    autoMergeMocks.monitorTeamV2.mockResolvedValue(null);
    vi.mocked(runTeamStartPreflight).mockClear();
    vi.mocked(runTeamStartPreflight).mockResolvedValue({ findings: [WARNING] });
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    errorSpy.mockRestore();
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    process.exitCode = 0;
    await rm(wd, { recursive: true, force: true }).catch(() => {});
  });

  it('prints the preflight findings and the workers in the --json output of a start', async () => {
    const logs = await captureLog(() => teamCommand(['1:claude', 'fix login bug', '--json']));

    expect(runTeamStartPreflight).toHaveBeenCalledTimes(1);
    const printed = JSON.parse(logs.at(-1) ?? '') as { preflight: unknown; workers: unknown[] };
    expect(printed.preflight).toEqual({ findings: [WARNING] });
    expect(printed.workers).toHaveLength(1);
  });
});
