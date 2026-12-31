import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { delimiter, join } from 'path';
import { tmpdir } from 'os';
import type { PluginConfig } from '../../shared/types.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

// team.ops.linkNodeModules at the entry point: startTeamV2 links the leader's packages into the worker worktree only when the switch is true and the backend is host.
// Tmux and the provider launch are mocked as in runtime-v2.pr-flow.test.ts; git, the worktree and the team state are real.

const mocks = vi.hoisted(() => ({
  containerBinDir: '/opt/omc',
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

// The worktree call stays real; the tests read the options it was given.
vi.mock('../git-worktree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git-worktree.js')>();
  return { ...actual, ensureWorkerWorktree: vi.fn(actual.ensureWorkerWorktree) };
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
  resolveContainerRuntimeBinary: (runtime: string) => `${mocks.containerBinDir}/${runtime}`,
  buildWorkerArgv: (agentType?: string) => [`/usr/bin/${agentType ?? 'claude'}`],
  assertHeadlessSupported: () => {},
  isHeadlessSupportedOnPlatform: () => true,
}));

vi.mock('../mcp-comm.js', () => ({
  queueInboxInstruction: mocks.queueInboxInstruction,
}));

// A git repository with one commit on `main` holding `package.json`. The leader's packages are installed after the commit:
// node_modules is ignored, so the leader stays clean, and the worktree, made from the commit, has no node_modules.
function initLeaderRepo(dir: string, packageJson: Record<string, unknown>): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-q']);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(['config', 'user.email', 'test@test.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, '.gitignore'), '.omc/\nnode_modules/\n');
  writeFileSync(join(dir, 'package.json'), JSON.stringify(packageJson, null, 2));
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial commit']);
  mkdirSync(join(dir, 'node_modules', 'left-pad'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
}

const PLAIN_PACKAGE = { name: 'demo', version: '1.0.0' };
const WORKSPACE_PACKAGE = { name: 'demo', private: true, workspaces: ['packages/*'] };
const INSTALL_NOTE = 'Install dependencies in this worktree';

describe('runtime-v2 linked node_modules', () => {
  let cwd = '';
  let home = '';
  let podmanRoot = '';

  beforeEach(async () => {
    vi.clearAllMocks();
    home = await mkdtemp(join(tmpdir(), 'node-modules-link-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_TEAM_WORKTREE_MODE', undefined);
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', undefined);
    mocks.containerBinDir = '/opt/omc';
    vi.resetModules();
    mocks.createTeamSession.mockResolvedValue({
      sessionName: 'node-modules-link-session',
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
    cwd = await mkdtemp(join(tmpdir(), 'node-modules-link-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (cwd) removeWithPushGuards(cwd);
    if (home) await rm(home, { recursive: true, force: true });
    if (podmanRoot) await rm(podmanRoot, { recursive: true, force: true });
    podmanRoot = '';
  });

  // Starts a one-worker team in a named worktree. `linkNodeModules` is left out of the config when it is undefined.
  async function startLinkedTeam(teamName: string, linkNodeModules: boolean | undefined): Promise<void> {
    const { startTeamV2 } = await import('../runtime-v2.js');
    const pluginConfig: PluginConfig = {
      team: { ops: { worktreeMode: 'named', ...(linkNodeModules === undefined ? {} : { linkNodeModules }) } },
    };
    await startTeamV2({
      teamName,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Task', description: 'Do it' }],
      cwd,
      pluginConfig,
    });
  }

  const worktreeOf = (teamName: string): string => join(cwd, '.omc', 'team', teamName, 'worktrees', 'worker-1');
  const overlayOf = (teamName: string): Promise<string> =>
    readFile(join(cwd, '.omc', 'state', 'team', teamName, 'workers', 'worker-1', 'AGENTS.md'), 'utf8');

  it.each([
    ['unset', undefined],
    ['false', false],
  ] as const)('links no packages and passes no linkNodeModules option when the switch is %s', async (label, value) => {
    const teamName = `link-off-${label}`;
    initLeaderRepo(cwd, PLAIN_PACKAGE);
    const { ensureWorkerWorktree } = await import('../git-worktree.js');

    await startLinkedTeam(teamName, value);

    expect(vi.mocked(ensureWorkerWorktree)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ensureWorkerWorktree).mock.calls[0]?.[3]).not.toHaveProperty('linkNodeModules');
    expect(existsSync(join(worktreeOf(teamName), 'node_modules'))).toBe(false);
    expect(await overlayOf(teamName)).not.toContain(INSTALL_NOTE);
  });

  it('links the leader package into the worktree when the switch is true on the host', async () => {
    const teamName = 'link-on';
    initLeaderRepo(cwd, PLAIN_PACKAGE);
    const { ensureWorkerWorktree } = await import('../git-worktree.js');

    await startLinkedTeam(teamName, true);

    expect(vi.mocked(ensureWorkerWorktree).mock.calls[0]?.[3]).toMatchObject({ linkNodeModules: true });
    const linked = join(worktreeOf(teamName), 'node_modules', 'left-pad');
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(existsSync(join(linked, 'index.js'))).toBe(true);
    expect(await overlayOf(teamName)).not.toContain(INSTALL_NOTE);
  });

  it.skipIf(process.platform === 'win32')('links no packages on the podman backend, where the leader checkout is not visible, even when the switch is true', async () => {
    const teamName = 'link-podman';
    initLeaderRepo(cwd, PLAIN_PACKAGE);
    const { ensureWorkerWorktree } = await import('../git-worktree.js');
    // The launch finds podman on PATH (the system temp dir is refused there, so the stub sits under the working directory, as in
    // container-launch.test.ts) and runs it to check the image. The stub goes first on PATH and exits 0 for an image that is present.
    podmanRoot = mkdtempSync(join(process.cwd(), '.node-modules-link-podman-'));
    const binDir = join(podmanRoot, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'podman'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(binDir, 'podman'), 0o755);
    mocks.containerBinDir = binDir;
    vi.stubEnv('PATH', [binDir, process.env.PATH ?? ''].join(delimiter));
    vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', 'podman');
    vi.stubEnv('OMC_TEAM_CONTAINER_IMAGE', 'img:1');

    await startLinkedTeam(teamName, true);

    expect(vi.mocked(ensureWorkerWorktree)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ensureWorkerWorktree).mock.calls[0]?.[3]).not.toHaveProperty('linkNodeModules');
    expect(existsSync(join(worktreeOf(teamName), 'node_modules'))).toBe(false);
  });

  it('tells the worker to install dependencies in a workspace repository, and links nothing', async () => {
    const teamName = 'link-workspaces';
    initLeaderRepo(cwd, WORKSPACE_PACKAGE);

    await startLinkedTeam(teamName, true);

    expect(existsSync(join(worktreeOf(teamName), 'node_modules'))).toBe(false);
    expect(await overlayOf(teamName)).toContain(INSTALL_NOTE);
  });
});
