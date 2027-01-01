import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstance,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { TeamConfig, TmuxServerIdentity } from '../types.js';
import { getWorktreePath } from '../git-worktree.js';

const INSTANCE_A = '55555555-5555-4555-8555-555555555555';
const INSTANCE_B = '66666666-6666-4666-8666-666666666666';
const TEST_START = Date.now();

// Yields inside an operation long enough for the other team's operation to run, and records the persisted markers.
const barrier = vi.hoisted(() => ({
  observe: undefined as (() => void) | undefined,
  async wait(): Promise<void> {
    this.observe?.();
    await new Promise((resolve) => setTimeout(resolve, 300));
    this.observe?.();
  },
}));


const tmuxServerIdentity: TmuxServerIdentity = {
  socket_path: '/tmp/omc-marker-isolation.sock',
  server_pid: 4242,
  process_started_at: process.platform === 'darwin'
    ? 'darwin:1700000000:123456'
    : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
};

const tmuxMocks = vi.hoisted(() => ({
  sanitizeName: vi.fn((name: string) => name),
  workerPaneBelongsToOwnedProviderTarget: vi.fn(),
  splitTeamWorkerPaneWithEvidence: vi.fn(),
  adoptWorkerPaneOwnership: vi.fn(),
  spawnOwnedWorkerInPane: vi.fn(),
  killOwnedWorkerPane: vi.fn(async () => undefined),
  getOwnedWorkerLiveness: vi.fn(async () => 'dead' as const),
  getWorkerLiveness: vi.fn(async () => 'dead' as const),
  waitForPaneReady: vi.fn(async () => undefined),
  capturePaneProcessTree: vi.fn(async () => null),
  terminatePaneProcessTree: vi.fn(async () => undefined),
  verifyTeamTargetOwnership: vi.fn(async () => ({ kind: 'owned' })),
  killWorkerPanes: vi.fn(),
}));

const modelMocks = vi.hoisted(() => ({
  buildWorkerArgv: vi.fn(() => ['/usr/bin/claude']),
  getWorkerEnv: vi.fn((teamName: string, workerName: string, agentType: string) => ({
    OMC_TEAM_WORKER: `${teamName}/${workerName}`,
    OMC_TEAM_NAME: teamName,
    OMC_WORKER_AGENT_TYPE: agentType,
  })),
  resolveDefaultWorkerModel: vi.fn(() => undefined),
  resolveClaudeWorkerModel: vi.fn(() => undefined),
  validateWorkerLaunchDescriptor: vi.fn((value: unknown) => value),
  resolveValidatedBinaryPath: vi.fn(() => '/usr/bin/claude'),
  clearResolvedPathCache: vi.fn(),
}));

const launchMocks = vi.hoisted(() => ({
  addToWorkerLaunchFencedCapture: vi.fn(async () => true),
  discardWorkerLaunchFencedCapture: vi.fn(async () => undefined),
  loadWorkerLaunchAttempt: vi.fn(async () => ({
    attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
  })),
  isWorkerLaunchAttemptAccepted: vi.fn(async () => true),
  retireWorkerLaunchAttempt: vi.fn(async () => true),
  terminateWorkerLaunchProvider: vi.fn(async () => true),
  retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (
    _attempt: unknown,
    reason: string,
    cleanup: () => Promise<boolean>,
    beforeProviderTermination?: (persisted?: unknown) => Promise<unknown>,
  ) => {
    if (reason === 'scale_down') await barrier.wait();
    await beforeProviderTermination?.(undefined);
    return cleanup();
  }),
}));

vi.mock('../../cli/tmux-utils.js', () => ({
  tmuxExec: vi.fn(),
  tmuxSpawn: vi.fn(() => ({ status: 0, stdout: 'demo-session:0\n', stderr: '' })),
}));

vi.mock('../model-contract.js', async (importOriginal) => ({
  assertSandboxAllowsWorktreeFlow: vi.fn(),
  isPromptModeAgent: () => false,
  buildWorkerArgv: modelMocks.buildWorkerArgv,
  clearResolvedPathCache: modelMocks.clearResolvedPathCache,
  resolveValidatedBinaryPath: modelMocks.resolveValidatedBinaryPath,
  getWorkerEnv: modelMocks.getWorkerEnv,
  withPrFlowEnv: (await importOriginal<typeof import('../model-contract.js')>()).withPrFlowEnv,
  hostLaunchBinary: (await importOriginal<typeof import('../model-contract.js')>()).hostLaunchBinary,
  readGuardDecision: (await importOriginal<typeof import('../model-contract.js')>()).readGuardDecision,
  recordableLaunchEnv: (await importOriginal<typeof import('../model-contract.js')>()).recordableLaunchEnv,
  removeWorkerContainer: (await importOriginal<typeof import('../model-contract.js')>()).removeWorkerContainer,
  resolveClaudeWorkerModel: modelMocks.resolveClaudeWorkerModel,
  resolveDefaultWorkerModel: modelMocks.resolveDefaultWorkerModel,
  validateWorkerLaunchDescriptor: modelMocks.validateWorkerLaunchDescriptor,
  assertHeadlessSupported: () => {},
  isHeadlessSupportedOnPlatform: () => true,
}));

vi.mock('../tmux-session.js', () => ({
  isHerdrSessionTarget: (value?: string | null) => typeof value === 'string' && value.trim().startsWith('herdr:'),
  providerForTeamTarget: (sessionName?: string | null, paneId?: string | null) => {
    if ((typeof sessionName === 'string' && sessionName.trim().startsWith('herdr:'))
      || (typeof paneId === 'string' && /^w[0-9a-z]+:p[0-9a-z]+$/i.test(paneId.trim()))) return 'herdr';
    if ((typeof sessionName === 'string' && sessionName.startsWith('cmux:'))
      || (typeof paneId === 'string' && paneId.trim().length > 0 && !paneId.trim().startsWith('%'))) return 'cmux';
    return 'tmux';
  },
  sanitizeName: tmuxMocks.sanitizeName,
  getWorkerLiveness: tmuxMocks.getWorkerLiveness,
  getOwnedWorkerLiveness: tmuxMocks.getOwnedWorkerLiveness,
  killWorkerPanes: tmuxMocks.killWorkerPanes,
  workerPaneBelongsToOwnedProviderTarget: tmuxMocks.workerPaneBelongsToOwnedProviderTarget,
  splitTeamWorkerPaneWithEvidence: tmuxMocks.splitTeamWorkerPaneWithEvidence,
  adoptWorkerPaneOwnership: tmuxMocks.adoptWorkerPaneOwnership,
  spawnOwnedWorkerInPane: tmuxMocks.spawnOwnedWorkerInPane,
  killOwnedWorkerPane: tmuxMocks.killOwnedWorkerPane,
  waitForPaneReady: tmuxMocks.waitForPaneReady,
  capturePaneProcessTree: tmuxMocks.capturePaneProcessTree,
  terminatePaneProcessTree: tmuxMocks.terminatePaneProcessTree,
  warnPaneTreeSurvivors: vi.fn(),
  verifyTeamTargetOwnership: tmuxMocks.verifyTeamTargetOwnership,
}));

vi.mock('../runtime-owner-client.js', () => ({ resolveRuntimeCliPath: () => '/runtime-cli.js' }));
vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...launchMocks,
  buildProviderEnvironment: (await importOriginal<typeof import('../worker-launch-ack.js')>()).buildProviderEnvironment,
}));

import { scaleDown, scaleUp } from '../scaling.js';

const DESCRIPTOR = {
  schema_version: 1 as const,
  provider: 'claude' as const,
  model: null,
  binary: '/usr/bin/claude',
  args: [] as string[],
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

function observeMarkers(repos: Record<string, string>, fence: 'active_scale_up' | 'active_scale_down'): Map<string, string> {
  const markers = new Map<string, string>();
  // Resolved here: absPath runs Git, which would inherit the marker of the operation that is running.
  const configs = Object.entries(repos).map(([team, repo]) => [team, absPath(repo, TeamPaths.config(team))] as const);
  barrier.observe = () => {
    for (const [team, path] of configs) {
      const config = JSON.parse(readFileSync(path, 'utf-8')) as Partial<Record<typeof fence, { descendant_marker?: string }>>;
      const marker = config[fence]?.descendant_marker;
      if (marker) markers.set(team, marker);
    }
  };
  return markers;
}

function writeHook(repoDir: string, hookLog: string): void {
  const hook = join(repoDir, '.git', 'hooks', 'post-checkout');
  writeFileSync(hook, `#!/bin/sh\nprintf '%s' "\${OMC_TEAM_SCALE_UP_OPERATION-}" > '${hookLog}'\nexit 0\n`);
  chmodSync(hook, 0o755);
}

async function seedTeam(
  repoDir: string,
  teamName: string,
  instanceId: string,
  workers: TeamConfig['workers'],
  workerCount: number,
  nextWorkerIndex: number,
): Promise<void> {
  const binding = createTeamInstanceBinding({ teamName, cwd: repoDir, instanceId });
  await reserveTeamInstance({ teamName, cwd: repoDir, instanceId });
  mkdirSync(binding.state_root, { recursive: true });
  const now = new Date(TEST_START).toISOString();
  const configPath = absPath(repoDir, TeamPaths.config(teamName));
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    name: teamName,
    instance_id: instanceId,
    tmux_session: 'demo-session:0',
    tmux_server_identity: tmuxServerIdentity,
    leader_cwd: repoDir,
    team_state_root: binding.state_root,
    task: 'marker isolation',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: workerCount,
    max_workers: 20,
    workers,
    next_task_id: 1,
    next_worker_index: nextWorkerIndex,
    worktree_mode: 'named',
    created_at: now,
    state_revision: 1,
    lifecycle_state: 'active',
    service_descriptor: {
      schema_version: 1,
      service_generation: 1,
      service_attempt_id: 'launch',
      workspace_root: repoDir,
      leader_branch: 'feature',
      auto_merge_enabled: false,
      cadence_policy: 'disabled',
    },
  }));
  writeFileSync(
    configPath.replace(/config\.json$/, 'manifest.json'),
    JSON.stringify({ schema_version: 2, instance_id: instanceId, tmux_server_identity: tmuxServerIdentity }),
  );
  await withTeamInstanceLifecycleLock(repoDir, teamName, async () => {
    await activateTeamInstanceUnderLock(binding);
  });
}

function createRepo(base: string, label: string): string {
  const repoDir = realpathSync(mkdtempSync(join(base, `${label}-`)));
  git(repoDir, 'init', '-q', '-b', 'feature');
  git(repoDir, 'config', 'user.email', 'test@example.invalid');
  git(repoDir, 'config', 'user.name', 'test');
  git(repoDir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repoDir, 'README.md'), `# ${label}\n`);
  git(repoDir, 'add', 'README.md');
  git(repoDir, 'commit', '-qm', 'init');
  return repoDir;
}

describe('scale operation descendant marker isolation', () => {
  const dirs: string[] = [];
  let previousStateDir: string | undefined;
  let previousPath: string | undefined;
  let previousGitLog: string | undefined;
  let previousRealGit: string | undefined;
  let previousPreserveDirty: string | undefined;

  function installGitWrapper(wrapperDir: string): { gitLog: string; realGit: string } {
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
    const gitLog = join(wrapperDir, 'git.log');
    const wrapper = join(wrapperDir, 'git');
    writeFileSync(wrapper, [
      '#!/bin/sh',
      'printf \'%s\t%s\t%s\n\' "$PWD" "$*" "${OMC_TEAM_SCALE_UP_OPERATION-}" >> "$OMC_TEST_GIT_LOG"',
      'exec "$OMC_TEST_REAL_GIT" "$@"',
      '',
    ].join('\n'));
    chmodSync(wrapper, 0o755);
    previousPath = process.env.PATH;
    previousGitLog = process.env.OMC_TEST_GIT_LOG;
    previousRealGit = process.env.OMC_TEST_REAL_GIT;
    process.env.PATH = `${wrapperDir}:${previousPath ?? ''}`;
    process.env.OMC_TEST_GIT_LOG = gitLog;
    process.env.OMC_TEST_REAL_GIT = realGit;
    return { gitLog, realGit };
  }

  function gitCalls(gitLog: string): Array<{ cwd: string; args: string; marker: string }> {
    return readFileSync(gitLog, 'utf-8').split('\n').filter(Boolean).map((line) => {
      const [cwd, args, marker] = line.split('\t');
      return { cwd, args, marker };
    });
  }

  beforeEach(() => {
    barrier.observe = undefined;
    tmuxMocks.workerPaneBelongsToOwnedProviderTarget.mockImplementation(async () => {
      await barrier.wait();
      return true;
    });
    tmuxMocks.splitTeamWorkerPaneWithEvidence.mockImplementation(async (
      splitTarget: string,
      direction: 'right' | 'down',
      cwd: string,
      provider: 'tmux' | 'cmux',
      identity?: TmuxServerIdentity,
    ) => ({
      commandSucceeded: true as const,
      provider,
      splitTarget,
      direction,
      rawOutput: '%12\n',
      stderr: '',
      paneId: '%12',
      ...(provider === 'tmux' && identity ? { tmuxServerIdentity: identity } : {}),
    }));
    tmuxMocks.adoptWorkerPaneOwnership.mockImplementation(async (input: {
      paneId: string;
      providerTarget: string;
      leaderPaneId: string;
      provider?: 'tmux' | 'cmux';
      tmuxServerIdentity?: TmuxServerIdentity;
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
          ? { tmuxServerIdentity: input.tmuxServerIdentity ?? tmuxServerIdentity }
          : {}),
      },
    }));
    tmuxMocks.spawnOwnedWorkerInPane.mockImplementation(async (
      _session: string,
      ownership: { paneId: string },
      config: { provider: string; instanceId?: string },
    ) => ({
      ownership,
      provider: config.provider,
      attempt: {
        attempt_id: `attempt-${ownership.paneId}`,
        instance_id: config.instanceId,
        currentPath: '/tmp/current',
        decisionPath: '/tmp/decision',
        startedPath: '/tmp/started',
      },
    }));
  });

  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousGitLog === undefined) delete process.env.OMC_TEST_GIT_LOG;
    else process.env.OMC_TEST_GIT_LOG = previousGitLog;
    if (previousRealGit === undefined) delete process.env.OMC_TEST_REAL_GIT;
    else process.env.OMC_TEST_REAL_GIT = previousRealGit;
    if (previousPreserveDirty === undefined) delete process.env.OMC_PRESERVE_DIRTY;
    else process.env.OMC_PRESERVE_DIRTY = previousPreserveDirty;
    previousStateDir = undefined;
    previousPath = undefined;
    previousGitLog = undefined;
    previousRealGit = undefined;
    previousPreserveDirty = undefined;
    vi.clearAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'linux')(
    'gives concurrent scale-ups their own persisted marker in Git and hook children',
    async () => {
      previousStateDir = process.env.OMC_STATE_DIR;
      const base = mkdtempSync(join(tmpdir(), 'omc-marker-isolation-'));
      const stateDir = join(base, 'state');
      const wrapperDir = join(base, 'bin');
      dirs.push(base);
      process.env.OMC_STATE_DIR = stateDir;
      mkdirSync(wrapperDir, { recursive: true });

      const repoA = createRepo(base, 'repo-a');
      const repoB = createRepo(base, 'repo-b');
      const hookA = join(repoA, 'hook.marker');
      const hookB = join(repoB, 'hook.marker');
      writeHook(repoA, hookA);
      writeHook(repoB, hookB);
      await seedTeam(repoA, 'team-a', INSTANCE_A, [{
        name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1',
        worker_cli: 'claude', launch_attempt_id: 'attempt-1', launch_descriptor: DESCRIPTOR,
      }], 1, 1);
      await seedTeam(repoB, 'team-b', INSTANCE_B, [{
        name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1',
        worker_cli: 'claude', launch_attempt_id: 'attempt-1', launch_descriptor: DESCRIPTOR,
      }], 1, 1);
      const { gitLog } = installGitWrapper(wrapperDir);

      const env = { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv;
      const markers = observeMarkers({ 'team-a': repoA, 'team-b': repoB }, 'active_scale_up');
      const results = Promise.all([
        scaleUp('team-a', 1, 'claude', [{ subject: 'demo', description: 'task' }], repoA, env),
        scaleUp('team-b', 1, 'claude', [{ subject: 'demo', description: 'task' }], repoB, env),
      ]);
      const [resultA, resultB] = await results;
      const markerA = markers.get('team-a');
      const markerB = markers.get('team-b');
      expect(markerA).toBeTruthy();
      expect(markerB).toBeTruthy();
      expect(markerA).not.toBe(markerB);
      expect(resultA, JSON.stringify(resultA)).toMatchObject({ ok: true });
      expect(resultB, JSON.stringify(resultB)).toMatchObject({ ok: true });
      expect(existsSync(gitLog)).toBe(true);
      const calls = gitCalls(gitLog);
      const addA = calls.find((call) => call.args.startsWith('worktree add ') && call.args.includes('team-a'));
      const addB = calls.find((call) => call.args.startsWith('worktree add ') && call.args.includes('team-b'));
      expect(addA?.marker).toBe(markerA);
      expect(addB?.marker).toBe(markerB);
      for (const call of calls) {
        if (!call.marker) continue;
        expect([markerA, markerB]).toContain(call.marker);
        if (call.cwd === repoA || call.args.includes('team-a')) expect(call.marker).toBe(markerA);
        if (call.cwd === repoB || call.args.includes('team-b')) expect(call.marker).toBe(markerB);
      }
      expect(readFileSync(hookA, 'utf-8')).toBe(markerA);
      expect(readFileSync(hookB, 'utf-8')).toBe(markerB);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'gives concurrent scale-downs their own persisted marker in Git and preservation children',
    async () => {
      previousStateDir = process.env.OMC_STATE_DIR;
      previousPreserveDirty = process.env.OMC_PRESERVE_DIRTY;
      const base = mkdtempSync(join(tmpdir(), 'omc-marker-down-'));
      const wrapperDir = join(base, 'bin');
      const stateDir = join(base, 'state');
      dirs.push(base);
      process.env.OMC_STATE_DIR = stateDir;
      process.env.OMC_PRESERVE_DIRTY = '1';
      mkdirSync(wrapperDir, { recursive: true });

      const repoA = createRepo(base, 'repo-a');
      const repoB = createRepo(base, 'repo-b');
      const wtA = getWorktreePath(repoA, 'team-a', 'worker-2');
      const wtB = getWorktreePath(repoB, 'team-b', 'worker-2');
      const branchA = 'omc-team/team-a/worker-2';
      const branchB = 'omc-team/team-b/worker-2';
      mkdirSync(dirname(wtA), { recursive: true });
      mkdirSync(dirname(wtB), { recursive: true });
      git(repoA, 'worktree', 'add', '-q', '-b', branchA, wtA, 'HEAD');
      git(repoB, 'worktree', 'add', '-q', '-b', branchB, wtB, 'HEAD');
      writeFileSync(join(wtA, 'README.md'), '# dirty A\n');
      writeFileSync(join(wtB, 'README.md'), '# dirty B\n');
      const worker = (index: number, paneId: string, wt?: string, branch?: string): TeamConfig['workers'][number] => ({
        name: `worker-${index}`, index, role: 'claude', assigned_tasks: [], pane_id: paneId,
        worker_cli: 'claude', launch_attempt_id: `attempt-${index}`, launch_descriptor: DESCRIPTOR,
        ...(wt && branch ? { worktree_path: wt, worktree_created: true, worktree_branch: branch } : {}),
      });
      await seedTeam(repoA, 'team-a', INSTANCE_A, [worker(1, '%1'), worker(2, '%2', wtA, branchA)], 2, 2);
      await seedTeam(repoB, 'team-b', INSTANCE_B, [worker(1, '%1'), worker(2, '%2', wtB, branchB)], 2, 2);
      const { gitLog } = installGitWrapper(wrapperDir);

      const env = { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv;
      const markers = observeMarkers({ 'team-a': repoA, 'team-b': repoB }, 'active_scale_down');
      const results = Promise.all([
        scaleDown('team-a', repoA, { workerNames: ['worker-2'], force: true }, env),
        scaleDown('team-b', repoB, { workerNames: ['worker-2'], force: true }, env),
      ]);
      const [resultA, resultB] = await results;
      const markerA = markers.get('team-a');
      const markerB = markers.get('team-b');
      expect(markerA).toBeTruthy();
      expect(markerB).toBeTruthy();
      expect(markerA).not.toBe(markerB);
      expect(resultA, JSON.stringify(resultA)).toMatchObject({ ok: true });
      expect(resultB, JSON.stringify(resultB)).toMatchObject({ ok: true });
      expect(resultA).toMatchObject({ removedWorkers: ['worker-2'] });
      expect(resultB).toMatchObject({ removedWorkers: ['worker-2'] });
      expect(existsSync(wtA)).toBe(false);
      expect(existsSync(wtB)).toBe(false);
      const calls = gitCalls(gitLog);
      const removeA = calls.find((call) => call.args.startsWith('worktree remove ') && call.args.includes('team-a'));
      const removeB = calls.find((call) => call.args.startsWith('worktree remove ') && call.args.includes('team-b'));
      expect(removeA?.marker).toBe(markerA);
      expect(removeB?.marker).toBe(markerB);
      const preserveA = calls.filter((call) => call.cwd === wtA || call.args.includes(wtA));
      const preserveB = calls.filter((call) => call.cwd === wtB || call.args.includes(wtB));
      expect(preserveA.length).toBeGreaterThan(0);
      expect(preserveB.length).toBeGreaterThan(0);
      for (const call of calls) {
        if (!call.marker) continue;
        expect([markerA, markerB]).toContain(call.marker);
        if (call.cwd === repoA || call.cwd === wtA || call.args.includes('team-a') || call.args.includes(wtA)) {
          expect(call.marker).toBe(markerA);
        }
        if (call.cwd === repoB || call.cwd === wtB || call.args.includes('team-b') || call.args.includes(wtB)) {
          expect(call.marker).toBe(markerB);
        }
      }
      for (const call of preserveA) expect(call.marker).toBe(markerA);
      for (const call of preserveB) expect(call.marker).toBe(markerB);
    },
  );
});
