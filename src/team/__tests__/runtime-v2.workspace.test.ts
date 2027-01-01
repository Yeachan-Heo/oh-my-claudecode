import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBranchName, getWorktreePath } from '../git-worktree.js';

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
    if (workspace) rmSync(workspace, { recursive: true, force: true });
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
      expect(git(join(workspace, name), ['worktree', 'list', '--porcelain'])).not.toContain(join(firstWorkerFolder, name));
    }
  });
});
