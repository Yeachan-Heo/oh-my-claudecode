import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { mkdirSync, realpathSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { tmpdir } from 'os';
import { TeamPaths, absPath } from '../state-paths.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

// The team PR flow at the entry point: startTeamV2 stores the flow and its base branch in the team config, and forces named worktrees.
// Tmux and the provider launch are mocked as in runtime-v2.gemini-preflight.test.ts; git and the team state are real.

const mocks = vi.hoisted(() => ({
  createTeamSession: vi.fn(),
  spawnWorkerInPane: vi.fn(),
  spawnOwnedWorkerInPane: vi.fn(),
  splitTeamWorkerPaneWithEvidence: vi.fn(),
  workerPaneBelongsToOwnedProviderTarget: vi.fn(async () => true),
  observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
  getOwnedWorkerLiveness: vi.fn(async () => 'dead' as const),
  adoptWorkerPaneOwnership: vi.fn(),
  deliverStartupInbox: vi.fn(),
  waitForPaneReady: vi.fn(),
  applyMainVerticalLayout: vi.fn(),
  tmuxExecAsync: vi.fn(),
  queueInboxInstruction: vi.fn(),
  workerPaneBelongsToProviderTarget: vi.fn(async () => true),
}));

const launchMocks = vi.hoisted(() => ({
  withWorkerLaunchAttemptFence: vi.fn(async (_attempt: unknown, fn: () => Promise<unknown>) => ({ ok: true as const, value: await fn() })),
}));

const FIXTURE_TMUX_SERVER_IDENTITY = {
  socket_path: '/tmp/omc-test-tmux.sock',
  server_pid: 4242,
  process_started_at: process.platform === 'darwin'
    ? 'darwin:1700000000:123456'
    : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
};

vi.mock('../worker-launch-ack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-launch-ack.js')>();
  return { ...actual, withWorkerLaunchAttemptFence: launchMocks.withWorkerLaunchAttemptFence };
});

vi.mock('../../cli/tmux-utils.js', () => ({
  tmuxExecAsync: mocks.tmuxExecAsync,
}));

vi.mock('../tmux-session.js', async importOriginal => ({
  ...await importOriginal<typeof import('../tmux-session.js')>(),
  createTeamSession: mocks.createTeamSession,
  spawnWorkerInPane: mocks.spawnWorkerInPane,
  spawnOwnedWorkerInPane: mocks.spawnOwnedWorkerInPane,
  splitTeamWorkerPaneWithEvidence: mocks.splitTeamWorkerPaneWithEvidence,
  workerPaneBelongsToOwnedProviderTarget: mocks.workerPaneBelongsToOwnedProviderTarget,
  observeTmuxServerIdentity: mocks.observeTmuxServerIdentity,
  getOwnedWorkerLiveness: mocks.getOwnedWorkerLiveness,
  adoptWorkerPaneOwnership: mocks.adoptWorkerPaneOwnership,
  deliverStartupInbox: mocks.deliverStartupInbox,
  waitForPaneReady: mocks.waitForPaneReady,
  paneHasActiveTask: vi.fn(() => false),
  paneLooksReady: vi.fn(() => true),
  applyMainVerticalLayout: mocks.applyMainVerticalLayout,
  workerPaneBelongsToProviderTarget: mocks.workerPaneBelongsToProviderTarget,
}));

vi.mock('../model-contract.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../model-contract.js')>(),
  resolveValidatedBinaryPath: (agentType?: string) => `/usr/bin/${agentType ?? 'claude'}`,
  resolveContainerRuntimeBinary: (runtime: string) => `/opt/omc/${runtime}`,
  buildWorkerArgv: (agentType?: string) => [`/usr/bin/${agentType ?? 'claude'}`],
  assertHeadlessSupported: () => {},
  isHeadlessSupportedOnPlatform: () => true,
}));

vi.mock('../mcp-comm.js', () => ({
  queueInboxInstruction: mocks.queueInboxInstruction,
}));

// A git repository with one commit on `branch`; the state directory is ignored so the leader stays clean.
function initLeaderRepo(dir: string, branch: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-q']);
  git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  git(['config', 'user.email', 'test@test.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, '.gitignore'), '.omc/\n');
  writeFileSync(join(dir, 'README.md'), '# Test\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial commit']);
}

const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const PR_LINE = 'gh pr create --fill --base main';

describe('runtime-v2 PR flow wiring', () => {
  let cwd = '';
  let home = '';

  beforeEach(async () => {
    vi.clearAllMocks();
    home = await mkdtemp(join(tmpdir(), 'pr-flow-wiring-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.resetModules();
    mocks.createTeamSession.mockResolvedValue({
      sessionName: 'pr-flow-wiring-session',
      leaderPaneId: '%1',
      workerPaneIds: [],
      sessionMode: 'split-pane',
      tmuxServerIdentity: FIXTURE_TMUX_SERVER_IDENTITY,
    });
    mocks.splitTeamWorkerPaneWithEvidence.mockImplementation(async (
      splitTarget: string,
      direction: 'right' | 'down',
      _cwd: string,
      provider: 'tmux' | 'cmux' = 'tmux',
      identity?: typeof FIXTURE_TMUX_SERVER_IDENTITY,
    ) => ({
      commandSucceeded: true as const,
      provider,
      splitTarget,
      direction,
      rawOutput: '%2\n',
      stderr: '',
      paneId: '%2',
      ...(provider === 'tmux' ? { tmuxServerIdentity: identity ?? FIXTURE_TMUX_SERVER_IDENTITY } : {}),
    }));
    mocks.adoptWorkerPaneOwnership.mockImplementation(async (input: {
      paneId: string;
      providerTarget: string;
      leaderPaneId: string;
      provider?: 'tmux' | 'cmux';
      tmuxServerIdentity?: typeof FIXTURE_TMUX_SERVER_IDENTITY;
    }) => ({
      ok: true as const,
      ownership: {
        provider: input.provider ?? 'tmux',
        providerTarget: input.providerTarget,
        paneId: input.paneId,
        splitTarget: '',
        leaderPaneId: input.leaderPaneId,
        reservedPaneIds: [],
        source: 'adopted' as const,
        ...(input.provider !== 'cmux'
          ? { tmuxServerIdentity: input.tmuxServerIdentity ?? FIXTURE_TMUX_SERVER_IDENTITY }
          : {}),
      },
    }));
    mocks.spawnWorkerInPane.mockResolvedValue(undefined);
    mocks.spawnOwnedWorkerInPane.mockImplementation(async (sessionName: string, ownership: { paneId: string }, config: { teamName: string; workerName: string; provider: string }) => {
      await mocks.spawnWorkerInPane(sessionName, ownership.paneId, config);
      return {
        ownership,
        provider: config.provider,
        attempt: {
          attempt_id: '11111111-1111-4111-8111-111111111111',
          team_name: config.teamName,
          worker_name: config.workerName,
          pane_id: ownership.paneId,
        },
      };
    });
    mocks.waitForPaneReady.mockResolvedValue(true);
    mocks.deliverStartupInbox.mockImplementation(async (context: {
      attempt: { attempt_id: string; team_name: string; worker_name: string };
    }) => {
      const workerDir = join(cwd, '.omc', 'state', 'team', context.attempt.team_name, 'workers', context.attempt.worker_name);
      const { mkdir } = await import('fs/promises');
      await mkdir(workerDir, { recursive: true });
      await writeFile(join(workerDir, 'status.json'), JSON.stringify({
        state: 'working',
        current_task_id: '1',
        updated_at: new Date().toISOString(),
        launch_attempt_id: context.attempt.attempt_id,
      }));
      return { ok: true, kind: 'attempted_unconfirmed' };
    });
    mocks.applyMainVerticalLayout.mockResolvedValue(undefined);
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
      if (args[0] === 'split-window') {
        return { stdout: '%2\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    mocks.queueInboxInstruction.mockResolvedValue({ ok: true, reason: 'transport_direct', transport: 'transport_direct' });
    cwd = await mkdtemp(join(tmpdir(), 'pr-flow-wiring-'));
    initLeaderRepo(cwd, 'main');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (cwd) removeWithPushGuards(cwd);
    if (home) await rm(home, { recursive: true, force: true });
  });

  it('stores the flow and its base branch in the team config and forces named worktrees', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '1');
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { readTeamConfig } = await import('../monitor.js');

    await startTeamV2({
      teamName: 'pr-flow-wiring',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const config = await readTeamConfig('pr-flow-wiring', cwd);
    expect(config?.worktree_mode).toBe('named');
    expect(config?.pr_flow_base_branch).toBe('main');
  });

  it('stores no base branch when the flow is off', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '');
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { readTeamConfig } = await import('../monitor.js');

    await startTeamV2({
      teamName: 'pr-flow-off',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const config = await readTeamConfig('pr-flow-off', cwd);
    expect(config?.pr_flow_base_branch).toBeUndefined();
  });

  // The stack base switch is read by the completing process from the team config, so start must store it in config.json and manifest.json.
  it('stores the stack base switch in config.json and manifest.json when the switch is on', async () => {
    vi.stubEnv('OMC_TEAM_STACK_BASE', '1');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'stack-base-on',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('stack-base-on')), 'utf-8'));
    const manifest = JSON.parse(await readFile(absPath(cwd, TeamPaths.manifest('stack-base-on')), 'utf-8'));
    expect(config.stack_base).toBe(true);
    expect(manifest.stack_base).toBe(true);
  });

  it('stores no stack base when the switch is off', async () => {
    vi.stubEnv('OMC_TEAM_STACK_BASE', '');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await startTeamV2({
      teamName: 'stack-base-off',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const config = JSON.parse(await readFile(absPath(cwd, TeamPaths.config('stack-base-off')), 'utf-8'));
    const manifest = JSON.parse(await readFile(absPath(cwd, TeamPaths.manifest('stack-base-off')), 'utf-8'));
    expect(config).not.toHaveProperty('stack_base');
    expect(manifest).not.toHaveProperty('stack_base');
  });

  // scripts/lib/unattended-mode.mjs finds the leader by the files a started team leaves, and the worker's hooks read the opt-out from the pane env.
  it('is an unattended run of the session that started it only, and passes the opt-out of saved work to the worker', async () => {
    vi.stubEnv('CLAUDE_SESSION_ID', 'leader-session');
    vi.stubEnv('OMC_PRESERVE_DIRTY', '0');
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { inUnattendedRun } = await import('../../../scripts/lib/unattended-mode.mjs');
    expect(inUnattendedRun(join(cwd, '.omc'), 'leader-session')).toBe(false);

    await startTeamV2({
      teamName: 'leader-run',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    expect(inUnattendedRun(join(cwd, '.omc'), 'leader-session')).toBe(true);
    expect(inUnattendedRun(join(cwd, '.omc'), 'other-session')).toBe(false);
    const paneConfig = mocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as { envVars: Record<string, string | undefined> } | undefined;
    expect(paneConfig?.envVars.OMC_PRESERVE_DIRTY).toBe('0');
  });

  // The worker's start: the pane env, the overlay on disk and the startup instruction follow the team's stored decision.
  it.each([
    ['on', '1', true],
    ['off', '', false],
  ] as const)('starts the worker with the flow %s: pane env, overlay and instruction', async (_label, flow, expectedOn) => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', flow);
    const { startTeamV2 } = await import('../runtime-v2.js');
    const teamName = `pr-flow-start-${expectedOn ? 'on' : 'off'}`;

    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const paneConfig = mocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as { envVars: Record<string, string | undefined> } | undefined;
    const overlay = await readFile(join(cwd, '.omc', 'state', 'team', teamName, 'workers', 'worker-1', 'AGENTS.md'), 'utf8');
    const instruction = mocks.queueInboxInstruction.mock.calls[0]?.[0]?.inbox as string | undefined;
    expect(paneConfig?.envVars.OMC_TEAM_PR_FLOW).toBe(expectedOn ? '1' : undefined);
    expect(Object.values(paneConfig?.envVars ?? {}).includes('core.hooksPath')).toBe(expectedOn);
    expect(overlay.includes(PR_LINE)).toBe(expectedOn);
    expect(instruction).toBeDefined();
    expect(instruction!.includes(PR_LINE)).toBe(expectedOn);
  });

  // The track-record switch is decided at start and stored in both config.json and manifest.json; workers never get the variable.
  it.each([
    ['on', '1', true],
    ['off', '', false],
  ] as const)('stores the track-record switch %s in config.json and manifest.json', async (_label, value, expected) => {
    vi.stubEnv('OMC_TEAM_TRACK_RECORD', value);
    const { startTeamV2 } = await import('../runtime-v2.js');
    const teamName = `track-record-${expected ? 'on' : 'off'}`;

    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const stateDir = join(cwd, '.omc', 'state', 'team', teamName);
    const config = JSON.parse(await readFile(join(stateDir, 'config.json'), 'utf8')) as { track_record_enabled?: boolean };
    const manifest = JSON.parse(await readFile(join(stateDir, 'manifest.json'), 'utf8')) as { track_record_enabled?: boolean };
    expect(config.track_record_enabled).toBe(expected);
    expect(manifest.track_record_enabled).toBe(expected);
  });

  // The task failure limit is decided at start and stored in both config.json and manifest.json, like the track-record switch.
  it('stores the task failure limit from OMC_TEAM_TASK_FAILURE_LIMIT in config.json and manifest.json', async () => {
    vi.stubEnv('OMC_TEAM_TASK_FAILURE_LIMIT', '5');
    const { startTeamV2 } = await import('../runtime-v2.js');
    const teamName = 'task-failure-limit-5';

    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const stateDir = join(cwd, '.omc', 'state', 'team', teamName);
    const config = JSON.parse(await readFile(join(stateDir, 'config.json'), 'utf8')) as { task_failure_limit?: number };
    const manifest = JSON.parse(await readFile(join(stateDir, 'manifest.json'), 'utf8')) as { task_failure_limit?: number };
    expect(config.task_failure_limit).toBe(5);
    expect(manifest.task_failure_limit).toBe(5);
  });

  // An unset or invalid variable stores no field, so the team counts the default limit and its claims are not refused by a stored limit.
  it.each([
    ['unset', undefined],
    ['invalid', 'x'],
    ['out-of-range', '101'],
  ] as const)('stores no task failure limit when OMC_TEAM_TASK_FAILURE_LIMIT is %s', async (label, value) => {
    vi.stubEnv('OMC_TEAM_TASK_FAILURE_LIMIT', value);
    const { startTeamV2 } = await import('../runtime-v2.js');
    // A team name is cut to 30 characters (sanitizeTeamName), so the name stays short enough to find its state directory.
    const teamName = `limit-${label}`;

    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const stateDir = join(cwd, '.omc', 'state', 'team', teamName);
    const config = JSON.parse(await readFile(join(stateDir, 'config.json'), 'utf8')) as Record<string, unknown>;
    const manifest = JSON.parse(await readFile(join(stateDir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    expect(config).not.toHaveProperty('task_failure_limit');
    expect(manifest).not.toHaveProperty('task_failure_limit');
  });

  // 0 is a valid explicit value: it is stored, and it turns the limit off.
  it('stores 0 from OMC_TEAM_TASK_FAILURE_LIMIT in config.json and manifest.json', async () => {
    vi.stubEnv('OMC_TEAM_TASK_FAILURE_LIMIT', '0');
    const { startTeamV2 } = await import('../runtime-v2.js');
    const teamName = 'task-failure-limit-0';

    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const stateDir = join(cwd, '.omc', 'state', 'team', teamName);
    const config = JSON.parse(await readFile(join(stateDir, 'config.json'), 'utf8')) as { task_failure_limit?: number };
    const manifest = JSON.parse(await readFile(join(stateDir, 'manifest.json'), 'utf8')) as { task_failure_limit?: number };
    expect(config.task_failure_limit).toBe(0);
    expect(manifest.task_failure_limit).toBe(0);
  });

  // Without config.json the team config is rebuilt from the manifest alone: both readers must keep the switch.
  it('reads the track-record switch from the manifest when config.json is gone', async () => {
    vi.stubEnv('OMC_TEAM_TRACK_RECORD', '1');
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { readTeamConfig } = await import('../monitor.js');
    const { teamReadConfig } = await import('../team-ops.js');
    const teamName = 'track-record-manifest-only';

    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });
    await rm(join(cwd, '.omc', 'state', 'team', teamName, 'config.json'));

    expect((await readTeamConfig(teamName, cwd))?.track_record_enabled).toBe(true);
    expect((await teamReadConfig(teamName, cwd))?.track_record_enabled).toBe(true);
  });

  it('refuses OMC_TEAM_RESUME_BRANCH when the worktree mode is disabled', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '');
    vi.stubEnv('OMC_TEAM_WORKTREE_MODE', '');
    vi.stubEnv('OMC_TEAM_RESUME_BRANCH', 'feature/resume');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'pr-flow-resume-disabled',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    })).rejects.toThrow('OMC_TEAM_RESUME_BRANCH needs a worktree mode other than disabled');
    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
  });

  it('refuses OMC_TEAM_RESUME_BRANCH for a team of two workers', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '');
    vi.stubEnv('OMC_TEAM_WORKTREE_MODE', 'named');
    vi.stubEnv('OMC_TEAM_RESUME_BRANCH', 'feature/resume');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'pr-flow-resume-two',
      workerCount: 2,
      agentTypes: ['claude', 'claude'],
      tasks: [{ subject: 'Task 1', description: 'Do it' }, { subject: 'Task 2', description: 'Do it too' }],
      cwd,
      pluginConfig: {},
    })).rejects.toThrow('OMC_TEAM_RESUME_BRANCH names one branch: start a single worker with it');
    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
  });

  it('refuses OMC_TEAM_RESUME_BRANCH under the PR flow, because the guard cannot push a resumed branch', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '1');
    vi.stubEnv('OMC_TEAM_RESUME_BRANCH', 'feature/resume');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'pr-flow-resume-flow',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    })).rejects.toThrow('OMC_TEAM_RESUME_BRANCH cannot be combined with OMC_TEAM_PR_FLOW=1');
    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
  });

  // The merge orchestrator watches omc-team/<team>/<worker>, not the resumed branch: the two cannot be combined.
  it('refuses OMC_TEAM_RESUME_BRANCH with auto-merge, because the orchestrator would merge another branch', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '');
    vi.stubEnv('OMC_TEAM_WORKTREE_MODE', 'named');
    vi.stubEnv('OMC_TEAM_RESUME_BRANCH', 'feature/resume');
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName: 'pr-flow-resume-automerge',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
      autoMerge: true,
    })).rejects.toThrow('OMC_TEAM_RESUME_BRANCH cannot be combined with auto-merge');
    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
  });

  // A reviewer task (critic) of a flow team gets no publication step and no PR line: neither in its overlay nor in its startup instruction.
  it('gives a reviewer task of the flow no publication step and no PR line, in the overlay and the instruction', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '1');
    const { startTeamV2 } = await import('../runtime-v2.js');
    const teamName = 'pr-flow-reviewer';

    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Review', description: 'Read the change and judge it.', role: 'critic' }],
      cwd,
      pluginConfig: {},
    });

    const overlay = await readFile(join(cwd, '.omc', 'state', 'team', teamName, 'workers', 'worker-1', 'AGENTS.md'), 'utf8');
    const instruction = mocks.queueInboxInstruction.mock.calls[0]?.[0]?.inbox as string | undefined;
    expect(overlay).not.toContain(PR_LINE);
    expect(overlay).not.toContain('PR: <url>');
    expect(instruction).toBeDefined();
    expect(instruction!).not.toContain(PR_LINE);
    expect(instruction!).not.toContain('PR: <url>');
  });

  // The resumed branch reaches the worker: the team config names it and the worker worktree is on it.
  it('starts the worker on the resumed branch when OMC_TEAM_RESUME_BRANCH names one', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '');
    vi.stubEnv('OMC_TEAM_WORKTREE_MODE', 'named');
    vi.stubEnv('OMC_TEAM_RESUME_BRANCH', 'feature/resume');
    execFileSync('git', ['branch', 'feature/resume'], { cwd, stdio: 'pipe' });
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { readTeamConfig } = await import('../monitor.js');

    await startTeamV2({
      teamName: 'pr-flow-resume-ok',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    const worker = (await readTeamConfig('pr-flow-resume-ok', cwd))?.workers[0];
    expect(worker?.worktree_branch).toBe('feature/resume');
    expect(execFileSync('git', ['branch', '--show-current'], { cwd: worker!.worktree_path!, encoding: 'utf8' }).trim()).toBe('feature/resume');
  });

  // The push guard needs git 2.31 or newer and checks it before the worker pane is split: on an older git no pane opens.
  it.skipIf(process.platform === 'win32')('refuses a worker on git older than 2.31 before any pane is split', async () => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', '1');
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const binDir = join(realpathSync.native(home), 'old-git-bin');
    mkdirSync(binDir);
    writeFileSync(
      join(binDir, 'git'),
      [
        '#!/bin/sh',
        'if [ "$1" = "version" ]; then',
        '  echo "git version 2.30.2"',
        '  exit 0',
        'fi',
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(
      startTeamV2({
        teamName: 'pr-flow-old-git',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Task', description: 'Do it' }],
        cwd,
        pluginConfig: {},
      }),
    ).rejects.toThrow('git 2.31 or newer is required');
    expect(mocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(mocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
  });

  // A recovered worker is started from the team's stored flow, not from the caller's environment: the stored flow wins both ways.
  it.each([
    ['stored on, caller off', '1', '', '1'],
    ['stored off, caller on', '', '1', undefined],
  ] as const)('the recovery pane env follows the stored flow (%s)', async (_label, storedFlow, callerFlow, expected) => {
    vi.stubEnv('OMC_TEAM_PR_FLOW', storedFlow);
    const { startTeamV2, buildRecoveryPaneContext } = await import('../runtime-v2.js');
    const teamName = `pr-flow-recovery-${storedFlow ? 'on' : 'off'}`;
    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig: {},
    });

    vi.stubEnv('OMC_TEAM_PR_FLOW', callerFlow);
    const pending = await buildRecoveryPaneContext(
      { teamName, cwd, workerName: 'worker-1', requestId: 'request-1', instanceId: INSTANCE_ID } as never,
      { workerName: 'worker-1', recoveryId: 'recovery-1', replacementGeneration: 1 } as never,
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], working_dir: cwd } as never,
      { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/claude', args: [] } as never,
      { provider: 'tmux', providerTarget: 'demo-session:0', paneId: '%2', splitTarget: '', leaderPaneId: '%1', reservedPaneIds: [], source: 'adopted' } as never,
      'attempt-1',
      INSTANCE_ID as never,
    );

    expect(pending.gate.env?.OMC_TEAM_PR_FLOW).toBe(expected);
    expect(Object.values(pending.gate.env ?? {}).includes('core.hooksPath')).toBe(expected === '1');
  });

  // A container worker of a team started from a subdirectory is recovered from the repository root: the container name comes from the team's leader_cwd.
  it('recovers a container worker of a team started from a subdirectory when recovery runs from the repository root', async () => {
    const { startTeamV2, buildRecoveryPaneContext } = await import('../runtime-v2.js');
    const { containerNameFor } = await import('../container-launch.js');
    const teamName = 'pr-flow-container-subdir';
    const pkg = join(cwd, 'pkg');
    await mkdir(pkg, { recursive: true });
    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd: pkg,
      pluginConfig: {},
    });
    const config = JSON.parse(await readFile(join(cwd, '.omc', 'state', 'team', teamName, 'config.json'), 'utf8')) as { instance_id: string; leader_cwd?: string };
    expect(config.leader_cwd).toBe(pkg);

    const descriptor = {
      schema_version: 1,
      provider: 'claude',
      model: null,
      binary: '/opt/omc/docker',
      args: ['run', '--name', containerNameFor(teamName, 'worker-1', pkg)],
    };
    const pending = await buildRecoveryPaneContext(
      { teamName, cwd, workerName: 'worker-1', requestId: 'request-1', instanceId: config.instance_id } as never,
      { workerName: 'worker-1', recoveryId: 'recovery-1', replacementGeneration: 1 } as never,
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], working_dir: pkg } as never,
      descriptor as never,
      { provider: 'tmux', providerTarget: 'demo-session:0', paneId: '%2', splitTarget: '', leaderPaneId: '%1', reservedPaneIds: [], source: 'adopted' } as never,
      'attempt-1',
      config.instance_id as never,
    );

    expect(pending.gate.workerName).toBe('worker-1');
    expect(pending.gate.providerArgv).toEqual(['/opt/omc/docker', 'run', '--name', containerNameFor(teamName, 'worker-1', pkg)]);
    // The recovered worker's leader directory and state root follow leader_cwd, not the repository root it was recovered from.
    expect(pending.gate.env?.OMC_TEAM_LEADER_CWD).toBe(pkg);
  });
});
