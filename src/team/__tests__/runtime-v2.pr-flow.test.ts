import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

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

describe('runtime-v2 PR flow wiring', () => {
  let cwd = '';
  let home = '';

  beforeEach(async () => {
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
    if (cwd) await rm(cwd, { recursive: true, force: true });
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
});
