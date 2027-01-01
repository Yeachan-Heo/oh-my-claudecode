import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBranchName, getWorktreePath } from '../git-worktree.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

// Startup of a multi-repository team (`repos`): each worker folder gets one copy of each repository. Tmux and the provider
// launch are mocked as in runtime-v2.node-modules.test.ts; git, the copies and the team state are real. The second worker's copy
// fails on purpose, after the first worker's copies exist.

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

const copyCalls = vi.hoisted(() => ({ count: 0 }));

const WORKER_ATTEMPT_ID = '11111111-1111-4111-8111-000000000001';
const TMUX_SERVER_IDENTITY = {
  socket_path: '/tmp/omc-test-tmux.sock',
  server_pid: 4242,
  process_started_at: process.platform === 'darwin'
    ? 'darwin:1700000000:123456'
    : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
};

vi.mock('../worker-launch-ack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-launch-ack.js')>();
  return {
    ...actual,
    withWorkerLaunchAttemptFence: vi.fn(async (_attempt: unknown, fn: () => Promise<unknown>) => ({ ok: true as const, value: await fn() })),
  };
});

// The copy call stays real, except that its second call fails.
vi.mock('../git-worktree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git-worktree.js')>();
  return {
    ...actual,
    ensureWorkerWorkspaceCopies: vi.fn((...args: Parameters<typeof actual.ensureWorkerWorkspaceCopies>) => {
      copyCalls.count += 1;
      if (copyCalls.count === 2) throw new Error('workspace_copy_failed: backend: simulated failure of the second worker copy');
      return actual.ensureWorkerWorkspaceCopies(...args);
    }),
  };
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

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

// A folder outside git with a workspace marker, and one git repository with one commit per name.
function makeWorkspace(repos: string[]): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-workspace-copies-')));
  writeFileSync(join(root, '.omc-workspace'), '{}\n');
  for (const name of repos) {
    const repo = join(root, name);
    mkdirSync(repo);
    git(repo, ['init', '-q']);
    writeFileSync(join(repo, 'README.md'), `${name}\n`);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'Initial commit']);
  }
  return root;
}

describe('runtime-v2 workspace copies', () => {
  let workspace = '';
  let home = '';

  beforeEach(() => {
    vi.clearAllMocks();
    copyCalls.count = 0;
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-workspace-copies-home-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_HOME', join(home, 'omc'));
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_WORKTREE_MODE', undefined);
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', undefined);
    vi.resetModules();
    mocks.createTeamSession.mockResolvedValue({
      sessionName: 'workspace-copies-session',
      leaderPaneId: '%1',
      workerPaneIds: [],
      sessionMode: 'split-pane',
    });
    mocks.tmuxExecAsync.mockResolvedValue({ stdout: '', stderr: '' });
    workspace = makeWorkspace(['backend', 'frontend']);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (workspace) removeWithPushGuards(workspace);
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it('removes the copies of the first worker when the copy of the second worker fails', async () => {
    const teamName = 'copies-rollback';
    const { startTeamV2 } = await import('../runtime-v2.js');

    await expect(startTeamV2({
      teamName,
      workerCount: 2,
      agentTypes: ['claude'],
      tasks: [
        { subject: 'Backend', description: 'Change the backend.' },
        { subject: 'Frontend', description: 'Change the frontend.' },
      ],
      cwd: workspace,
      repos: ['backend', 'frontend'],
      pluginConfig: {},
    })).rejects.toThrow(/^workspace_copy_failed: backend/);

    expect(copyCalls.count).toBe(2);
    const firstWorkerFolder = getWorktreePath(workspace, teamName, 'worker-1');
    expect(existsSync(firstWorkerFolder)).toBe(false);
    for (const name of ['backend', 'frontend']) {
      expect(git(join(workspace, name), ['branch', '--list', getBranchName(teamName, 'worker-1')])).toBe('');
      expect(git(join(workspace, name), ['worktree', 'list', '--porcelain'])).not.toContain(join(firstWorkerFolder, name).replace(/\\/g, '/'));
    }
  });

  // Tmux and the provider launch succeed: the split gives the worker a pane, and the worker reports that it is working.
  function mockSuccessfulLaunch(teamName: string): void {
    mocks.createTeamSession.mockResolvedValue({
      sessionName: 'workspace-copies-session',
      leaderPaneId: '%1',
      workerPaneIds: [],
      sessionMode: 'split-pane',
      tmuxServerIdentity: TMUX_SERVER_IDENTITY,
    });
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args[0] === 'split-window' ? '%2\n' : '',
      stderr: '',
    }));
    mocks.splitTeamWorkerPaneWithEvidence.mockImplementation(async (splitTarget: string, direction: string) => ({
      commandSucceeded: true,
      provider: 'tmux',
      splitTarget,
      direction,
      rawOutput: '%2\n',
      stderr: '',
      paneId: '%2',
      tmuxServerIdentity: TMUX_SERVER_IDENTITY,
    }));
    mocks.adoptWorkerPaneOwnership.mockImplementation(async (input: { paneId: string; providerTarget: string; leaderPaneId: string }) => ({
      ok: true,
      ownership: {
        provider: 'tmux',
        providerTarget: input.providerTarget,
        paneId: input.paneId,
        splitTarget: '',
        leaderPaneId: input.leaderPaneId,
        reservedPaneIds: [],
        source: 'adopted',
        tmuxServerIdentity: TMUX_SERVER_IDENTITY,
      },
    }));
    mocks.spawnOwnedWorkerInPane.mockImplementation(async (_sessionName: string, ownership: { paneId: string }, config: { teamName: string; workerName: string }) => ({
      ownership,
      provider: 'tmux',
      attempt: { attempt_id: WORKER_ATTEMPT_ID, team_name: config.teamName, worker_name: config.workerName, pane_id: ownership.paneId },
    }));
    mocks.waitForPaneReady.mockResolvedValue(true);
    mocks.deliverStartupInbox.mockImplementation(async (context: { attempt: { attempt_id: string; worker_name: string } }) => {
      const workerDir = join(workspace, '.omc', 'state', 'team', teamName, 'workers', context.attempt.worker_name);
      mkdirSync(workerDir, { recursive: true });
      writeFileSync(join(workerDir, 'status.json'), JSON.stringify({
        state: 'working',
        current_task_id: '1',
        updated_at: new Date().toISOString(),
        launch_attempt_id: context.attempt.attempt_id,
      }));
      return { ok: true, kind: 'attempted_unconfirmed' };
    });
    mocks.applyMainVerticalLayout.mockResolvedValue(undefined);
    mocks.queueInboxInstruction.mockResolvedValue({ ok: true, reason: 'transport_direct', transport: 'transport_direct' });
  }

  it('starts one Codex worker in a parent folder that is a repository too, and refuses pushes in each repository', async () => {
    const teamName = 'copies-start';
    mockSuccessfulLaunch(teamName);
    // The parent folder holds a commit of its own, so its push reaches the guard like the copies' pushes do.
    git(workspace, ['init', '-q']);
    writeFileSync(join(workspace, '.gitignore'), '.omc/\n');
    git(workspace, ['add', '.gitignore']);
    git(workspace, ['commit', '-q', '-m', 'Initial commit']);
    const origins = join(home, 'origins');
    mkdirSync(origins);
    const remotes = {
      parent: join(origins, 'parent.git'),
      backend: join(origins, 'backend.git'),
      frontend: join(origins, 'frontend.git'),
    };
    for (const origin of Object.values(remotes)) git(origins, ['init', '-q', '--bare', origin]);
    git(workspace, ['remote', 'add', 'origin', remotes.parent]);
    git(join(workspace, 'backend'), ['remote', 'add', 'origin', remotes.backend]);
    git(join(workspace, 'frontend'), ['remote', 'add', 'origin', remotes.frontend]);

    const { startTeamV2 } = await import('../runtime-v2.js');
    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'Backend', description: 'Change the backend.' }],
      cwd: workspace,
      repos: ['backend', 'frontend'],
      pluginConfig: {},
    });

    const repos = [
      { name: 'backend', repo_root: join(workspace, 'backend') },
      { name: 'frontend', repo_root: join(workspace, 'frontend') },
    ];
    const readWorkspaceRepos = (path: string): unknown => (JSON.parse(readFileSync(path, 'utf-8')) as { workspace_repos?: unknown }).workspace_repos;
    expect(readWorkspaceRepos(absPath(workspace, TeamPaths.config(teamName)))).toEqual(repos);
    expect(readWorkspaceRepos(absPath(workspace, TeamPaths.manifest(teamName)))).toEqual(repos);

    const workerFolder = getWorktreePath(workspace, teamName, 'worker-1');
    expect(readFileSync(join(workerFolder, 'AGENTS.md'), 'utf-8')).toContain('backend/, frontend/.');

    const paneConfig = mocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as { envVars: Record<string, string> } | undefined;
    expect(paneConfig).toBeDefined();
    const env = { ...process.env, ...paneConfig?.envVars };
    for (const cwd of [workspace, join(workerFolder, 'backend'), join(workerFolder, 'frontend')]) {
      const pushed = spawnSync('git', ['push', 'origin', 'HEAD:refs/heads/feature'], { cwd, env, encoding: 'utf-8', stdio: 'pipe', windowsHide: true });
      expect(pushed.status).not.toBe(0);
      expect(pushed.stderr).toContain('may not push');
    }
    for (const origin of Object.values(remotes)) {
      expect(git(origin, ['for-each-ref', '--format=%(refname)'])).toBe('');
    }
  });
});
