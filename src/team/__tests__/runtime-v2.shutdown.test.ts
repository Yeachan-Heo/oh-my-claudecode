import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { execFileSync } from 'child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir, tmpdir } from 'os';
import { createWorkerWorktree } from '../git-worktree.js';
import {
  awaitWorkerLaunchAcknowledgement,
  awaitWorkerLaunchProviderStarted,
  buildWorkerLaunchBootstrapSpec,
  prepareWorkerLaunchAttempt,
  runWorkerLaunchBootstrap,
  terminateWorkerLaunchProvider,
  type WorkerLaunchAttempt,
} from '../worker-launch-ack.js';
import { currentProcessStartIdentity, isProcessIdentityDead, publishOwnerEpoch } from '../team-owner-epoch.js';
import * as ownerEpoch from '../team-owner-epoch.js';
import { createTeamInstanceBinding, reserveTeamInstance } from '../team-instance.js';
import * as teamInstanceModule from '../team-instance.js';
import * as processIdentityLockModule from '../process-identity-lock.js';
import * as processUtilsModule from '../../platform/process-utils.js';
import { requestOwnerShutdown } from '../runtime-owner-shutdown.js';
import { resolveRuntimeCliPath, startServiceOwner } from '../runtime-owner-client.js';
import { absPath, canonicalTeamOmcRoot, TeamPaths, teamStateRoot } from '../state-paths.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { readRevisionedTeamConfig, readShutdownAck } from '../monitor.js';

const TEAM_INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const REPLACEMENT_INSTANCE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
type WorkerLivenessInput = Parameters<typeof import('../tmux-session.js').getWorkerLiveness>[0];
type WorkerLiveness = Awaited<ReturnType<typeof import('../tmux-session.js').getWorkerLiveness>>;
type OwnedWorkerLivenessInput = Parameters<typeof import('../tmux-session.js').getOwnedWorkerLiveness>[0];

async function reserveFixtureInstance(teamName: string, cwd: string, instanceId = TEAM_INSTANCE_ID): Promise<void> {
  await reserveTeamInstance({ teamName, cwd, instanceId });
}

function fixtureTeamRoot(cwd: string, teamName: string): string {
  return teamStateRoot(cwd, teamName);
}

/** The files of the agent pool that hold a team spend reservation: the pool the usage ledger keeps under the OMC root. */
function reservedTeamSpendFiles(cwd: string): string[] {
  const folder = join(getOmcRoot(cwd), 'state', 'jev', 'pool-agents');
  return existsSync(folder) ? readdirSync(folder) : [];
}

const tmuxMocks = vi.hoisted(() => {
  const tmuxServerIdentity = {
    socket_path: '/tmp/omc-test-tmux.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  };
  const getWorkerLiveness = vi.fn(async (_paneId: WorkerLivenessInput): Promise<WorkerLiveness> => 'dead');
  return {
    tmuxServerIdentity,
    killWorkerPanes: vi.fn(async () => undefined),
    killTeamSession: vi.fn(async () => true),
    isWorkerAlive: vi.fn(async () => false),
    getWorkerLiveness,
    getOwnedWorkerLiveness: vi.fn(async (ownership: OwnedWorkerLivenessInput): Promise<WorkerLiveness> => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return getWorkerLiveness(ownership.paneId);
    }),
    observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
    adoptWorkerPaneOwnership: vi.fn(async (input: {
      provider: string;
      providerTarget: string;
      paneId: string;
      tmuxServerIdentity?: typeof tmuxServerIdentity;
    }) => ({
      ok: true as const,
      ownership: {
        provider: input.provider,
        providerTarget: input.providerTarget,
        paneId: input.paneId,
        splitTarget: '',
        leaderPaneId: '',
        reservedPaneIds: [],
        source: 'adopted' as const,
        ...(input.provider === 'tmux' ? { tmuxServerIdentity: input.tmuxServerIdentity ?? tmuxServerIdentity } : {}),
      },
    })),
    killOwnedWorkerPane: vi.fn(async () => undefined),
    verifyTeamTargetOwnership: vi.fn(async (): Promise<{ kind: 'owned' | 'unavailable' | 'foreign' | 'provider_mismatch' }> => ({ kind: 'owned' })),
    observeTeamSessionTargetPresence: vi.fn(async (): Promise<{ kind: 'owned' | 'absent' | 'present_unowned' | 'unknown' }> => ({ kind: 'owned' })),
  };
});

vi.mock('../tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return {
    ...actual,
    killWorkerPanes: tmuxMocks.killWorkerPanes,
    killTeamSession: tmuxMocks.killTeamSession,
    isWorkerAlive: tmuxMocks.isWorkerAlive,
    getWorkerLiveness: tmuxMocks.getWorkerLiveness,
    getOwnedWorkerLiveness: tmuxMocks.getOwnedWorkerLiveness,
    observeTmuxServerIdentity: tmuxMocks.observeTmuxServerIdentity,
    adoptWorkerPaneOwnership: tmuxMocks.adoptWorkerPaneOwnership,
    killOwnedWorkerPane: tmuxMocks.killOwnedWorkerPane,
    verifyTeamTargetOwnership: tmuxMocks.verifyTeamTargetOwnership,
    observeTeamSessionTargetPresence: tmuxMocks.observeTeamSessionTargetPresence,
  };




});

const monitorMocks = vi.hoisted(() => ({ readShutdownAck: vi.fn(), writeShutdownRequest: vi.fn() }));

vi.mock('../monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../monitor.js')>();
  monitorMocks.readShutdownAck.mockImplementation(actual.readShutdownAck);
  monitorMocks.writeShutdownRequest.mockImplementation(actual.writeShutdownRequest);
  return {
    ...actual,
    readShutdownAck: monitorMocks.readShutdownAck,
    writeShutdownRequest: monitorMocks.writeShutdownRequest,
  };
});

const activeLaunches: Array<{ attempt: WorkerLaunchAttempt; bootstrap: Promise<unknown> }> = [];

async function prepareAcceptedLaunch(
  cwd: string,
  teamName: string,
  workerName: string,
  paneId: string,
  options: { provider?: 'claude' | 'grok'; providerScript?: string } = {},
): Promise<WorkerLaunchAttempt> {
  const attempt = await prepareWorkerLaunchAttempt({
    cwd,
    teamName,
    workerName,
    paneId,
    instanceId: TEAM_INSTANCE_ID,
    provider: options.provider ?? 'claude',
    runtimeCliPath: resolveRuntimeCliPath(),
    context: { kind: 'initial' },
  });
  const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
    attempt,
    [process.execPath, '-e', options.providerScript ?? 'setInterval(()=>{},1000)'],
    cwd,
  ));
  activeLaunches.push({ attempt, bootstrap });
  const acknowledgement = await awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 });
  if (!acknowledgement.ok) {
    throw new Error(`fixture_launch_ack_failed:${workerName}`);
  }
  if (!(await awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 10_000, pollIntervalMs: 5 }))) {
    throw new Error(`fixture_provider_start_failed:${workerName}`);
  }
  return attempt;
}

describe('readShutdownAck validation', () => {
  let cwd: string;
  const requestedAt = '2026-01-01T00:00:00.000Z';

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-monitor-shutdown-ack-'));
    vi.stubEnv('OMC_STATE_DIR', join(cwd, 'omc-state'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  });

  it.each([
    ['missing file', undefined, undefined, false],
    ['valid legacy', { status: 'accept' }, undefined, true],
    ['valid legacy reject', { status: 'reject' }, undefined, true],
    ['valid extra field', { status: 'accept', source: 'legacy' }, undefined, true],
    ['valid timestamped', { status: 'reject', reason: 'still working', updated_at: requestedAt }, undefined, true],
    ['malformed JSON', '{', undefined, false],
    ['null', null, undefined, false],
    ['array', [], undefined, false],
    ['primitive', 1, undefined, false],
    ['missing status', {}, undefined, false],
    ['unknown status', { status: 'pending' }, undefined, false],
    ['non-string reason', { status: 'accept', reason: 1 }, undefined, false],
    ['null updated_at', { status: 'accept', updated_at: null }, undefined, false],
    ['numeric updated_at', { status: 'accept', updated_at: 1 }, undefined, false],
    ['empty updated_at', { status: 'accept', updated_at: '' }, undefined, false],
    ['invalid updated_at', { status: 'accept', updated_at: 'not-a-date' }, undefined, false],
    ['missing fresh timestamp', { status: 'reject' }, requestedAt, false],
    ['stale timestamp', { status: 'reject', updated_at: '2025-12-31T23:59:59.999Z' }, requestedAt, false],
    ['equal timestamp', { status: 'accept', updated_at: requestedAt }, requestedAt, true],
    ['equal timezone timestamp', { status: 'accept', updated_at: '2025-12-31T19:00:00.000-05:00' }, requestedAt, true],
    ['newer timestamp', { status: 'reject', updated_at: '2026-01-01T00:00:00.001Z' }, requestedAt, true],
    ['stale timezone timestamp', { status: 'reject', updated_at: '2026-01-01T01:59:59.999+02:00' }, requestedAt, false],
    ['invalid fresh timestamp', { status: 'accept', updated_at: 'not-a-date' }, requestedAt, false],
    ['empty requestedAfter', { status: 'accept', updated_at: requestedAt }, '', false],
    ['invalid requestedAfter', { status: 'accept', updated_at: requestedAt }, 'not-a-date', false],
  ])('validates %s', async (_label, value, requestedAfter, accepted) => {
    if (value !== undefined) {
      const path = absPath(cwd, TeamPaths.shutdownAck('shutdown-ack-team', 'worker-1'));
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
    }
    await expect(readShutdownAck('shutdown-ack-team', 'worker-1', cwd, requestedAfter))
      .resolves.toStrictEqual(accepted ? value : null);
  });
});

describe('shutdownTeamV2 detached worktree cleanup', () => {
  let repoDir: string;
  let previousOmcStateDir: string | undefined;

  beforeEach(() => {
    previousOmcStateDir = process.env.OMC_STATE_DIR;
    tmuxMocks.killWorkerPanes.mockClear();
    tmuxMocks.killTeamSession.mockClear();
    tmuxMocks.isWorkerAlive.mockReset();
    tmuxMocks.isWorkerAlive.mockResolvedValue(false);
    tmuxMocks.getWorkerLiveness.mockReset();
    tmuxMocks.getWorkerLiveness.mockResolvedValue('dead');
    tmuxMocks.getOwnedWorkerLiveness.mockClear();
    tmuxMocks.getOwnedWorkerLiveness.mockImplementation(async (ownership: OwnedWorkerLivenessInput): Promise<WorkerLiveness> => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return tmuxMocks.getWorkerLiveness(ownership.paneId);
    });
    tmuxMocks.observeTmuxServerIdentity.mockReset();
    tmuxMocks.observeTmuxServerIdentity.mockResolvedValue('matching');
    tmuxMocks.adoptWorkerPaneOwnership.mockImplementation(async (input: {
      provider: string;
      providerTarget: string;
      paneId: string;
      tmuxServerIdentity?: typeof tmuxMocks.tmuxServerIdentity;
    }) => ({
      ok: true as const,
      ownership: {
        provider: input.provider,
        providerTarget: input.providerTarget,
        paneId: input.paneId,
        splitTarget: '',
        leaderPaneId: '',
        reservedPaneIds: [],
        source: 'adopted' as const,
        ...(input.provider === 'tmux'
          ? { tmuxServerIdentity: input.tmuxServerIdentity ?? tmuxMocks.tmuxServerIdentity }
          : {}),
      },
    }));
    tmuxMocks.killOwnedWorkerPane.mockResolvedValue(undefined);
    tmuxMocks.verifyTeamTargetOwnership.mockResolvedValue({ kind: 'owned' });
    tmuxMocks.observeTeamSessionTargetPresence.mockReset();
    tmuxMocks.observeTeamSessionTargetPresence.mockResolvedValue({ kind: 'owned' });
    repoDir = mkdtempSync(join(homedir(), 'omc-runtime-v2-shutdown-'));
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
    writeFileSync(join(repoDir, 'README.md'), '# test\n', 'utf-8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
    process.env.OMC_STATE_DIR = join(repoDir, '.omc-state');
  });

  afterEach(async () => {
    for (const { attempt, bootstrap } of activeLaunches.splice(0)) {
      await terminateWorkerLaunchProvider(attempt, 2_000).catch(() => false);
      await bootstrap.catch(() => undefined);
    }
    if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousOmcStateDir;
    rmSync(repoDir, { recursive: true, force: true });
  });

  it('removes dormant team-created worktrees during normal shutdown', async () => {
    const teamName = 'shutdown-team';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');

    const worktree = createWorkerWorktree(teamName, 'worker1', repoDir);
    expect(existsSync(worktree.path)).toBe(true);

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 });

    expect(existsSync(worktree.path)).toBe(false);
    expect(existsSync(teamRoot)).toBe(false);
  });
  describe('team spend reservation at shutdown', () => {
    const SPEND_KEYS = ['OMC_SPEND_CEILING_TOKENS', 'OMC_SPEND_LAUNCH_BOUND_TOKENS'] as const;
    let previousSpend: Record<(typeof SPEND_KEYS)[number], string | undefined>;

    beforeEach(() => {
      previousSpend = {
        OMC_SPEND_CEILING_TOKENS: process.env.OMC_SPEND_CEILING_TOKENS,
        OMC_SPEND_LAUNCH_BOUND_TOKENS: process.env.OMC_SPEND_LAUNCH_BOUND_TOKENS,
      };
      process.env.OMC_SPEND_CEILING_TOKENS = '1000000000000';
      process.env.OMC_SPEND_LAUNCH_BOUND_TOKENS = '10000';
    });

    afterEach(() => {
      for (const key of SPEND_KEYS) {
        const value = previousSpend[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    async function reserveTeamSpend(teamName: string): Promise<void> {
      const { admitTeamStartOf } = await import('../../features/usage-ledger/index.js');
      const admission = await admitTeamStartOf(getOmcRoot(repoDir), { agentTypes: ['claude'], teamName, teamStateRoot: canonicalTeamOmcRoot(repoDir) });
      expect(admission.ok).toBe(true);
      expect(reservedTeamSpendFiles(repoDir)).toHaveLength(1);
    }

    /** Admits a start of a team whose state lives under teamCwd; the reservation is held in the pool of repoDir. */
    async function admitTeamSpendOf(teamName: string, teamCwd: string): Promise<void> {
      const { admitTeamStartOf } = await import('../../features/usage-ledger/index.js');
      const admission = await admitTeamStartOf(getOmcRoot(repoDir), { agentTypes: ['claude'], teamName, teamStateRoot: canonicalTeamOmcRoot(teamCwd) });
      expect(admission.ok).toBe(true);
    }

    /** A team whose state lives under teamCwd, with the config a cleaned shutdown needs. */
    async function createTeamFixtureAt(teamName: string, teamCwd: string): Promise<void> {
      await reserveFixtureInstance(teamName, teamCwd);
      const teamRoot = fixtureTeamRoot(teamCwd, teamName);
      mkdirSync(teamRoot, { recursive: true });
      writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
        name: teamName,
        instance_id: TEAM_INSTANCE_ID,
        tmux_server_identity: tmuxMocks.tmuxServerIdentity,
        task: 'demo',
        agent_type: 'claude',
        worker_launch_mode: 'interactive',
        worker_count: 0,
        max_workers: 20,
        workers: [],
        created_at: new Date().toISOString(),
        tmux_session: `${teamName}:0`,
        leader_pane_id: null,
        hud_pane_id: null,
        resize_hook_name: null,
        resize_hook_target: null,
        next_task_id: 1,
      }, null, 2), 'utf-8');
    }

    it('releases the reservation of a team started from a subdirectory when that subdirectory shuts it down', async () => {
      // The default layout: the team state of every directory of the repo is anchored at the repository root.
      delete process.env.OMC_STATE_DIR;
      const subdir = join(repoDir, 'packages', 'app');
      mkdirSync(subdir, { recursive: true });
      await createTeamFixtureAt('shutdown-spend-subdir', subdir);
      await admitTeamSpendOf('shutdown-spend-subdir', subdir);
      expect(reservedTeamSpendFiles(repoDir)).toHaveLength(1);

      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2('shutdown-spend-subdir', subdir, { timeoutMs: 0 })).resolves.toEqual({ outcome: 'cleaned' });

      expect(reservedTeamSpendFiles(repoDir)).toEqual([]);
    });

    it('keeps apart the reservations of two teams of one name in two state roots', async () => {
      // The default layout: each repository has its own state root. A subdirectory shares the root of its repository, so the
      // second team lives in a nested repository of its own.
      delete process.env.OMC_STATE_DIR;
      const appDir = join(repoDir, 'packages', 'app');
      const libDir = join(repoDir, 'packages', 'lib');
      mkdirSync(appDir, { recursive: true });
      mkdirSync(libDir, { recursive: true });
      execFileSync('git', ['init'], { cwd: libDir, stdio: 'pipe' });
      await createTeamFixtureAt('shutdown-spend-same-name', appDir);
      await createTeamFixtureAt('shutdown-spend-same-name', libDir);
      await admitTeamSpendOf('shutdown-spend-same-name', appDir);
      await admitTeamSpendOf('shutdown-spend-same-name', libDir);
      expect(reservedTeamSpendFiles(repoDir)).toHaveLength(2);

      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2('shutdown-spend-same-name', appDir, { timeoutMs: 0 })).resolves.toEqual({ outcome: 'cleaned' });

      expect(reservedTeamSpendFiles(repoDir)).toHaveLength(1);
    });

    it('releases the team spend reservation when shutdown cleans the team', async () => {
      const teamName = 'shutdown-spend-cleaned';
      await reserveFixtureInstance(teamName, repoDir);
      const teamRoot = fixtureTeamRoot(repoDir, teamName);
      mkdirSync(teamRoot, { recursive: true });
      writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
        name: teamName,
        instance_id: TEAM_INSTANCE_ID,
        tmux_server_identity: tmuxMocks.tmuxServerIdentity,
        task: 'demo',
        agent_type: 'claude',
        worker_launch_mode: 'interactive',
        worker_count: 0,
        max_workers: 20,
        workers: [],
        created_at: new Date().toISOString(),
        tmux_session: `${teamName}:0`,
        leader_pane_id: null,
        hud_pane_id: null,
        resize_hook_name: null,
        resize_hook_target: null,
        next_task_id: 1,
      }, null, 2), 'utf-8');
      await reserveTeamSpend(teamName);

      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 })).resolves.toEqual({ outcome: 'cleaned' });

      expect(reservedTeamSpendFiles(repoDir)).toEqual([]);
    });

    it('keeps the team spend reservation when shutdown preserves the team state', async () => {
      const teamName = 'shutdown-spend-preserved';
      mkdirSync(fixtureTeamRoot(repoDir, teamName), { recursive: true });
      await reserveTeamSpend(teamName);

      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 })).resolves.toEqual({
        outcome: 'preserved', reason: 'config_missing_cleanup_evidence', workers: [],
      });

      expect(reservedTeamSpendFiles(repoDir)).toHaveLength(1);
    });
  });

  it('keeps team state when dirty worktrees are preserved during shutdown', async () => {
    const teamName = 'shutdown-dirty-team';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');

    const worktree = createWorkerWorktree(teamName, 'worker-dirty', repoDir);
    writeFileSync(join(worktree.path, 'dirty.txt'), 'dirty', 'utf-8');

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 });

    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(teamRoot)).toBe(true);
  });




  it('keeps worktrees and team state when config is missing but clean metadata exists', async () => {
    const teamName = 'shutdown-missing-config-clean-metadata';
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    const worktree = createWorkerWorktree(teamName, 'worker-clean', repoDir);
    expect(existsSync(teamRoot)).toBe(true);
    expect(existsSync(join(teamRoot, 'worktrees.json'))).toBe(true);

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 });

    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(teamRoot)).toBe(true);
    expect(existsSync(join(teamRoot, 'worktrees.json'))).toBe(true);
  });

  it('keeps team state when config is missing but worktree root AGENTS backup exists', async () => {
    const teamName = 'shutdown-backup-only-team';
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    const backupPath = join(teamRoot, 'workers', 'worker-1', 'worktree-root-agents.json');
    mkdirSync(join(teamRoot, 'workers', 'worker-1'), { recursive: true });
    writeFileSync(backupPath, JSON.stringify({
      worktreePath: join(getOmcRoot(repoDir), 'team', teamName, 'worktrees', 'worker-1'),
      hadOriginal: true,
      originalContent: 'original',
      installedContent: 'managed',
      installedAt: new Date().toISOString(),
    }), 'utf-8');

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 });

    expect(existsSync(teamRoot)).toBe(true);
    expect(existsSync(backupPath)).toBe(true);
  });

  it('keeps team state when config is missing but worktree metadata is corrupt', async () => {
    const teamName = 'shutdown-corrupt-metadata-team';
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    writeFileSync(join(teamRoot, 'worktrees.json'), '{not-json', 'utf-8');

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 });

    expect(existsSync(teamRoot)).toBe(true);
    expect(existsSync(join(teamRoot, 'worktrees.json'))).toBe(true);
  });

  it('uses the canonical team state root in worktree shutdown ack instructions', async () => {
    const teamName = 'shutdown-worktree-ack-team';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });

    const worktree = createWorkerWorktree(teamName, 'worker-wt', repoDir);
    writeFileSync(join(worktree.path, 'dirty.txt'), 'dirty', 'utf-8');

    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-wt',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        working_dir: worktree.path,
        team_state_root: teamRoot,
        worktree_path: worktree.path,
        worktree_created: true,
      }],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 });

    const inbox = readFileSync(join(teamRoot, 'workers', 'worker-wt', 'inbox.md'), 'utf-8');
    expect(inbox).toContain('$OMC_TEAM_STATE_ROOT/workers/worker-wt/shutdown-ack.json');
    expect(inbox).not.toContain(`Write your ack to: .omc/state/team/${teamName}`);
  });

  it('keeps worktrees and team state when a worker pane remains alive after shutdown kill', async () => {
    const teamName = 'shutdown-live-pane-team';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const worktree = createWorkerWorktree(teamName, 'worker-live', repoDir);
    const launchAttempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-live', '%42');
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-live',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        pane_id: '%42',
        worker_cli: 'claude',
        launch_attempt_id: launchAttempt.attempt_id,
        launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] },
        working_dir: worktree.path,
        team_state_root: teamRoot,
        worktree_path: worktree.path,
        worktree_created: true,
      }],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');
    tmuxMocks.getWorkerLiveness.mockResolvedValue('alive');

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 })).resolves.toEqual({
      outcome: 'preserved', reason: 'worker_panes_alive', workers: ['worker-live'],
    });

    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(teamRoot)).toBe(true);
    expect(existsSync(launchAttempt.currentPath)).toBe(true);
    expect(existsSync(`${launchAttempt.decisionPath}.retired.cleanup-complete`)).toBe(false);
  });



  it('keeps worktrees and team state when pane liveness probe is unknown after shutdown kill', async () => {
    const teamName = 'shutdown-unknown-pane-team';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const worktree = createWorkerWorktree(teamName, 'worker-unknown', repoDir);
    const launchAttempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-unknown', '%44');
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-unknown',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        pane_id: '%44',
        worker_cli: 'claude',
        launch_attempt_id: launchAttempt.attempt_id,
        launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] },
        working_dir: worktree.path,
        team_state_root: teamRoot,
        worktree_path: worktree.path,
        worktree_created: true,
      }],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');
    tmuxMocks.getWorkerLiveness.mockResolvedValue('unknown');

    const binding = createTeamInstanceBinding({
      teamName,
      cwd: repoDir,
      instanceId: TEAM_INSTANCE_ID,
    });
    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true })).resolves.toEqual({
      outcome: 'preserved', reason: 'worker_process_reaped_pane_unconfirmed', workers: ['worker-unknown'],
    });

    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(teamRoot)).toBe(true);
    expect(existsSync(absPath(repoDir, TeamPaths.teamInstanceReservation(
      binding.workspace_hash,
      teamName,
    )))).toBe(true);
    expect(existsSync(absPath(repoDir, TeamPaths.teamInstanceCleanupReceipt(
      binding.workspace_hash,
      teamName,
      TEAM_INSTANCE_ID,
    )))).toBe(false);
  });

  it('logs pane cleanup errors while keeping worktrees and team state', async () => {
    const teamName = 'shutdown-kill-error-team';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const worktree = createWorkerWorktree(teamName, 'worker-kill-error', repoDir);
    const launchAttempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-kill-error', '%45');
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-kill-error',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        pane_id: '%45',
        worker_cli: 'claude',
        launch_attempt_id: launchAttempt.attempt_id,
        launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] },
        working_dir: worktree.path,
        team_state_root: teamRoot,
        worktree_path: worktree.path,
        worktree_created: true,
      }],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');
    tmuxMocks.getWorkerLiveness.mockResolvedValue('alive');
    tmuxMocks.killOwnedWorkerPane.mockRejectedValueOnce(new Error('pane kill failed'));

    const binding = createTeamInstanceBinding({
      teamName,
      cwd: repoDir,
      instanceId: TEAM_INSTANCE_ID,
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    try {
      await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true })).resolves.toEqual({
        outcome: 'preserved', reason: 'worker_process_reaped_pane_unconfirmed', workers: ['worker-kill-error'],
      });
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join(''))
        .toContain('worker pane cleanup failed for worker-kill-error: pane kill failed');
    } finally {
      stderr.mockRestore();
    }

    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(teamRoot)).toBe(true);
    expect(existsSync(absPath(repoDir, TeamPaths.teamInstanceReservation(
      binding.workspace_hash,
      teamName,
    )))).toBe(true);
    expect(existsSync(absPath(repoDir, TeamPaths.teamInstanceCleanupReceipt(
      binding.workspace_hash,
      teamName,
      TEAM_INSTANCE_ID,
    )))).toBe(false);
  });

  it('keeps worktrees and team state when tmux cleanup fails before liveness is proven', async () => {
    const teamName = 'shutdown-kill-fails-team';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const worktree = createWorkerWorktree(teamName, 'worker-kill-fails', repoDir);
    const launchAttempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-kill-fails', '%43');
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-kill-fails',
        index: 1,
        role: 'executor',
        assigned_tasks: [],
        pane_id: '%43',
        worker_cli: 'claude',
        launch_attempt_id: launchAttempt.attempt_id,
        launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] },
        working_dir: worktree.path,
        team_state_root: teamRoot,
        worktree_path: worktree.path,
        worktree_created: true,
      }],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: '%1',
      tmux_window_owned: true,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');
    tmuxMocks.killTeamSession.mockResolvedValueOnce(false);

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 })).resolves.toEqual({
      outcome: 'failed', reason: 'tmux_cleanup_failed', detail: 'tmux cleanup unverified',
    });

    expect(tmuxMocks.killTeamSession).toHaveBeenCalledWith(`${teamName}:0`, [], '%1', {
      sessionMode: 'dedicated-window',
      tmuxServerIdentity: tmuxMocks.tmuxServerIdentity,
    });
    expect(existsSync(worktree.path)).toBe(true);
    expect(existsSync(teamRoot)).toBe(true);
  });

  it('retries dedicated-window shutdown after the original window is already gone', async () => {
    const teamName = 'shutdown-window-absent-retry';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: '%1',
      tmux_window_owned: true,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');
    tmuxMocks.observeTeamSessionTargetPresence.mockResolvedValue({ kind: 'absent' });
    tmuxMocks.verifyTeamTargetOwnership.mockResolvedValue({ kind: 'unavailable' });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, {
      timeoutMs: 0,
      force: true,
      instanceId: TEAM_INSTANCE_ID,
    })).resolves.toEqual({ outcome: 'cleaned' });

    expect(tmuxMocks.observeTeamSessionTargetPresence).toHaveBeenCalledWith({
      sessionName: `${teamName}:0`,
      sessionMode: 'dedicated-window',
      leaderPaneId: '%1',
      tmuxServerIdentity: tmuxMocks.tmuxServerIdentity,
    });
    expect(tmuxMocks.killTeamSession).toHaveBeenCalledWith(`${teamName}:0`, [], '%1', {
      sessionMode: 'dedicated-window',
      tmuxServerIdentity: tmuxMocks.tmuxServerIdentity,
    });
    expect(existsSync(join(teamRoot, 'config.json'))).toBe(false);
  });

  it('preserves dedicated-window shutdown when the window remains without the leader pane', async () => {
    const teamName = 'shutdown-window-unowned';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: '%1',
      tmux_window_owned: true,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      next_task_id: 1,
    }, null, 2), 'utf-8');
    tmuxMocks.observeTeamSessionTargetPresence.mockResolvedValue({ kind: 'present_unowned' });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, {
      timeoutMs: 0,
      force: true,
      instanceId: TEAM_INSTANCE_ID,
    })).resolves.toEqual({
      outcome: 'preserved',
      reason: 'provider_cleanup_unverified',
      workers: ['leader-fixed'],
    });

    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(existsSync(join(teamRoot, 'config.json'))).toBe(true);
  });



  it.each([false, true])('blocks %s force shutdown before effects while recovery is active', async force => {
    const teamName = force ? 'shutdown-active-force' : 'shutdown-active-normal';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 1, max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%77' }],
      created_at: new Date().toISOString(), tmux_session: `${teamName}:0`, lifecycle_state: 'active', state_revision: 4,
      active_recovery: { request_id: 'request-active', recovery_id: 'recovery-active', worker_name: 'worker-1',
        owner_epoch: 2, owner_nonce: 'owner', phase: 'active', state_revision: 4,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
      next_task_id: 1,
    }));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force }))
      .rejects.toThrow('shutdown_blocked:active_recovery:recovery-active');
    expect(tmuxMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(existsSync(configPath)).toBe(true);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('active');
  });

  it('does not commit shutdown lifecycle or kill panes when manifest projection fails', async () => {
    const teamName = 'shutdown-projection-failure';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 1, max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%77' }],
      created_at: new Date().toISOString(), tmux_session: `${teamName}:0`, lifecycle_state: 'active',
      state_revision: 4, next_task_id: 1,
    }));
    mkdirSync(join(teamRoot, 'manifest.json'));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true }))
      .rejects.toThrow('invalid_persisted_state');
    expect(tmuxMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({ lifecycle_state: 'active', state_revision: 4 });
  });

  it('blocks shutdown before effects while a scale-down reservation is active', async () => {
    const teamName = 'shutdown-active-scale-down';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    const now = new Date().toISOString();
    writeFileSync(configPath, JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 2, max_workers: 20,
      workers: [
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%77' },
        { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%78' },
      ],
      created_at: now, tmux_session: `${teamName}:0`, lifecycle_state: 'active', state_revision: 4,
      active_scale_down: { operation_id: 'scale-down-active', phase: 'draining', pid: process.pid,
        process_started_at: 'test-process-start', workers: [{ name: 'worker-2', pane_id: '%78' }],
        state_revision: 4, created_at: now, updated_at: now },
      next_task_id: 1,
    }));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true }))
      .rejects.toThrow('shutdown_blocked:active_scale_down:scale-down-active');
    expect(tmuxMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(configPath, 'utf8')).lifecycle_state).toBe('active');
  });

  /** Writes an active team with the given workers and optional sleep; returns the config path. */
  function writeTeamWithSleep(
    teamName: string,
    workers: Array<Record<string, unknown>>,
    sleep?: Record<string, unknown>,
  ): string {
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    const now = new Date().toISOString();
    writeFileSync(configPath, JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: workers.length, max_workers: 20, workers,
      created_at: now, tmux_session: `${teamName}:0`, lifecycle_state: 'active', state_revision: 4,
      ...(sleep ? { sleep } : {}),
      next_task_id: 1,
    }));
    return configPath;
  }

  const parkedWorker = (name: string, index: number, parkedPaneId: string): Record<string, unknown> => ({
    name, index, role: 'executor', assigned_tasks: [],
    parked: { pane_id: parkedPaneId, reason: 'sleep', interrupted: false, parked_at: new Date().toISOString(), conversation: null },
  });

  const sleepOf = (phase: 'stopping' | 'waking', owner: Record<string, unknown>): Record<string, unknown> => {
    const now = new Date().toISOString();
    return { phase, reason: 'user', owner, requested_at: now, updated_at: now };
  };
  const liveSleepOwner = (): Record<string, unknown> => ({ pid: process.pid, process_started_at: currentProcessStartIdentity() });
  const deadSleepOwner = (): Record<string, unknown> => ({
    pid: 999999,
    process_started_at: process.platform === 'darwin' ? 'darwin:1700000000:123456' : 'linux:424242',
  });

  it.each([false, true])('counts parked workers without a pane as stopped and touches no pane (force=%s)', async force => {
    const teamName = force ? 'shutdown-stopped-force' : 'shutdown-stopped-normal';
    await reserveFixtureInstance(teamName, repoDir);
    const configPath = writeTeamWithSleep(teamName, [parkedWorker('worker-1', 1, '%5'), parkedWorker('worker-2', 2, '%6')]);
    tmuxMocks.killOwnedWorkerPane.mockClear();
    tmuxMocks.killWorkerPanes.mockClear();
    monitorMocks.writeShutdownRequest.mockClear();

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 25, force }))
      .resolves.toEqual({ outcome: 'cleaned' });

    // The parked pane numbers may belong to other panes now: none is killed, and no request is written to a stopped worker.
    expect(tmuxMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(tmuxMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(JSON.stringify(tmuxMocks.killTeamSession.mock.calls)).not.toMatch(/%5|%6/);
    expect(monitorMocks.writeShutdownRequest).not.toHaveBeenCalled();
    expect(existsSync(configPath)).toBe(false);
  });

  it('keeps a worker with neither a pane nor a parked record unverified without --force', async () => {
    // Guard for the rule without the new fields: this passes on the old code as well.
    const teamName = 'shutdown-no-pane-plain';
    await reserveFixtureInstance(teamName, repoDir);
    const configPath = writeTeamWithSleep(teamName, [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }]);
    mkdirSync(join(fixtureTeamRoot(repoDir, teamName), 'workers', 'worker-1'), { recursive: true });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 })).resolves.toEqual({
      outcome: 'preserved',
      reason: 'provider_cleanup_unverified',
      workers: ['worker-1'],
    });
    expect(existsSync(configPath)).toBe(true);
  });

  it.each(['stopping', 'waking'] as const)('blocks shutdown before any effect while a %s sleep has a live owner', async phase => {
    const teamName = `shutdown-sleep-live-${phase}`;
    await reserveFixtureInstance(teamName, repoDir);
    const configPath = writeTeamWithSleep(teamName, [parkedWorker('worker-1', 1, '%5')], sleepOf(phase, liveSleepOwner()));
    tmuxMocks.killOwnedWorkerPane.mockClear();

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, force: true }))
      .rejects.toThrow('shutdown_blocked:team_sleep');
    expect(tmuxMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({ lifecycle_state: 'active', state_revision: 4 });
  });

  it.each(['stopping', 'waking'] as const)('does not block shutdown for a %s sleep whose owner is dead', async phase => {
    // Guard that a dead owner never blocks: this passes on the old code as well.
    const teamName = `shutdown-sleep-dead-${phase}`;
    await reserveFixtureInstance(teamName, repoDir);
    writeTeamWithSleep(teamName, [parkedWorker('worker-1', 1, '%5')], sleepOf(phase, deadSleepOwner()));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 })).resolves.toEqual({ outcome: 'cleaned' });
  });

  it('rechecks the sleep under the lock after the wait and blocks the shutdown there', async () => {
    const teamName = 'shutdown-sleep-during-wait';
    await reserveFixtureInstance(teamName, repoDir);
    const configPath = writeTeamWithSleep(teamName, [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%77' }]);
    mkdirSync(join(fixtureTeamRoot(repoDir, teamName), 'workers', 'worker-1'), { recursive: true });
    tmuxMocks.killOwnedWorkerPane.mockClear();
    // The sleep starts while the worker is waited for, so only the check under the lock after the wait can see it.
    const readAck = monitorMocks.readShutdownAck.getMockImplementation()!;
    let sleepWritten = false;
    monitorMocks.readShutdownAck.mockImplementation(async (...args: Parameters<typeof readAck>) => {
      if (!sleepWritten) {
        sleepWritten = true;
        const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
        writeFileSync(configPath, JSON.stringify({ ...persisted, sleep: sleepOf('stopping', liveSleepOwner()) }));
      }
      return readAck(...args);
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    try {
      await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 25 })).rejects.toThrow('shutdown_blocked:team_sleep');
      expect(sleepWritten).toBe(true);
      expect(tmuxMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    } finally {
      monitorMocks.readShutdownAck.mockImplementation(readAck);
    }
  });

  it('does not promise survival to a rejecting worker when forced shutdown proceeds with cleanup', async () => {
    tmuxMocks.killOwnedWorkerPane.mockClear();
    const teamName = 'shutdown-worker-rejected-force';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    const workerRoot = join(teamRoot, 'workers', 'worker-1');
    mkdirSync(workerRoot, { recursive: true });
    const launchAttempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-1', '%77');
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 1, max_workers: 20,
      workers: [{
        name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%77',
        worker_cli: 'claude', launch_attempt_id: launchAttempt.attempt_id,
        launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] },
      }],
      created_at: new Date().toISOString(), tmux_session: `${teamName}:0`, lifecycle_state: 'active', state_revision: 4,
      next_task_id: 1,
    }));
    writeFileSync(join(workerRoot, 'shutdown-ack.json'), JSON.stringify({
      status: 'reject', reason: 'still working', updated_at: '2099-01-01T00:00:00.000Z',
    }));
    let inbox = '';
    let events = '';
    tmuxMocks.getWorkerLiveness.mockResolvedValue('alive');
    tmuxMocks.killOwnedWorkerPane.mockImplementationOnce(async () => {
      inbox = readFileSync(join(workerRoot, 'inbox.md'), 'utf8');
      events = readFileSync(join(teamRoot, 'events.jsonl'), 'utf8');
      tmuxMocks.getWorkerLiveness.mockResolvedValue('dead');
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 1_000, force: true }))
      .resolves.toEqual({ outcome: 'cleaned' });

    expect(tmuxMocks.killOwnedWorkerPane).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      paneId: '%77', provider: 'tmux', tmuxServerIdentity: tmuxMocks.tmuxServerIdentity,
    }));
    expect(events.trim().split('\n').map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
      type: 'shutdown_ack', worker: 'worker-1', reason: 'reject:still working',
    }));
    expect(existsSync(teamRoot)).toBe(false);
    const shutdownRoot = process.platform === 'win32' ? teamRoot : '$OMC_TEAM_STATE_ROOT';
    expect(inbox).toContain(`Write your ack to: ${shutdownRoot}/workers/worker-1/shutdown-ack.json`);
    expect(inbox).toContain('Accept: {"status":"accept","reason":"ok","updated_at":"<iso>"}');
    expect(inbox).not.toContain('remain active for task work and mailbox instructions');
    expect(inbox).not.toContain('do not exit because of this request');
    expect(inbox).toContain('forced shutdown');
    expect(inbox).toContain('rejection does not veto termination');
    expect(inbox).toContain('do not resume task work');
  });

  async function writePromptModeWorkerConfig(teamName: string, attempt: WorkerLaunchAttempt): Promise<string> {
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(join(teamRoot, 'workers', 'worker-1'), { recursive: true });
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'grok', worker_launch_mode: 'interactive',
      worker_count: 1, max_workers: 20,
      workers: [{
        name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%78',
        worker_cli: 'grok', launch_attempt_id: attempt.attempt_id,
        launch_descriptor: { schema_version: 1, provider: 'grok', model: null, binary: '/bin/echo', args: ['-p', 'go'] },
      }],
      created_at: new Date().toISOString(), tmux_session: `${teamName}:0`, lifecycle_state: 'active', state_revision: 4,
      next_task_id: 1,
    }));
    // The launch wrapper keeps the pane after the provider exits; it dies only when the leader kills it.
    tmuxMocks.getWorkerLiveness.mockResolvedValue('alive');
    tmuxMocks.killOwnedWorkerPane.mockImplementationOnce(async () => {
      tmuxMocks.getWorkerLiveness.mockResolvedValue('dead');
    });
    return teamRoot;
  }

  async function prepareExitedPromptWorker(teamName: string): Promise<string> {
    await reserveFixtureInstance(teamName, repoDir);
    // Let the provider finish its turn only after the launcher has recorded startup.
    // A fixed lifetime can end before the process identity probe runs on a busy host.
    const finish = join(repoDir, 'finish-turn');
    const attempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-1', '%78', {
      provider: 'grok',
      providerScript: `
        const { existsSync } = require('node:fs');
        const poll = setInterval(() => {
          if (existsSync(${JSON.stringify(finish)})) clearInterval(poll);
        }, 25);
      `,
    });
    writeFileSync(finish, '');
    const { observeWorkerLaunchProvider } = await import('../worker-launch-ack.js');
    await vi.waitFor(async () => {
      expect(await observeWorkerLaunchProvider(attempt)).toBe('dead');
    }, { timeout: 10_000, interval: 50 });
    return writePromptModeWorkerConfig(teamName, attempt);
  }

  it('stops waiting for a shutdown ack from a worker whose provider already exited', async () => {
    const teamName = 'shutdown-provider-exited';
    const teamRoot = await prepareExitedPromptWorker(teamName);

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    const startedAt = Date.now();
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 20_000 }))
      .resolves.toEqual({ outcome: 'cleaned' });

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(existsSync(teamRoot)).toBe(false);
  }, 30_000);

  it('honors a rejection from an exited worker whose ack could not be read once', async () => {
    tmuxMocks.killOwnedWorkerPane.mockClear();
    const teamName = 'shutdown-exited-reject';
    const teamRoot = await prepareExitedPromptWorker(teamName);
    writeFileSync(join(teamRoot, 'workers', 'worker-1', 'shutdown-ack.json'), JSON.stringify({
      status: 'reject', reason: 'still working', updated_at: '2099-01-01T00:00:00.000Z',
    }));
    // A transient read failure (EIO) reads as null, exactly like a missing ack.
    monitorMocks.readShutdownAck.mockResolvedValueOnce(null);

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 20_000 }))
      .rejects.toThrow('shutdown_rejected:worker-1:still working');
    expect(tmuxMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    // the once-implementation queued for the kill that did not happen must not reach a later test
    tmuxMocks.killOwnedWorkerPane.mockReset();
    tmuxMocks.killOwnedWorkerPane.mockResolvedValue(undefined);
  }, 30_000);

  it('still waits out the ack timeout for a worker whose provider is running', async () => {
    const teamName = 'shutdown-provider-running';
    await reserveFixtureInstance(teamName, repoDir);
    const attempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-1', '%78', { provider: 'grok' });
    await writePromptModeWorkerConfig(teamName, attempt);
    const readAck = monitorMocks.readShutdownAck.getMockImplementation()!;
    const readsAt: number[] = [];
    monitorMocks.readShutdownAck.mockImplementation(async (...args: Parameters<typeof readAck>) => {
      readsAt.push(Date.now());
      return readAck(...args);
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    const startedAt = Date.now();
    try {
      await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 2_500 }))
        .resolves.toEqual({ outcome: 'cleaned' });
    } finally {
      monitorMocks.readShutdownAck.mockImplementation(readAck);
    }

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_500);
    // The wait ends at its deadline (counted from the requests, just before the first read), not a poll interval past it.
    expect(readsAt.at(-1)! - readsAt[0]!).toBeLessThan(3_000);
  }, 30_000);

  it('honors a rejection that arrives while the wait is between two reads', async () => {
    const teamName = 'shutdown-late-reject';
    await reserveFixtureInstance(teamName, repoDir);
    const attempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-1', '%78', { provider: 'grok' });
    const teamRoot = await writePromptModeWorkerConfig(teamName, attempt);
    tmuxMocks.killOwnedWorkerPane.mockClear();
    // The rejection is written right after the second read (~2s into a 3.5s wait). The next 2s poll would come after the deadline, so
    // only a read at the end of the wait sees it.
    const readAck = monitorMocks.readShutdownAck.getMockImplementation()!;
    let reads = 0;
    monitorMocks.readShutdownAck.mockImplementation(async (...args: Parameters<typeof readAck>) => {
      const ack = await readAck(...args);
      if (++reads === 2) {
        writeFileSync(join(teamRoot, 'workers', 'worker-1', 'shutdown-ack.json'), JSON.stringify({
          status: 'reject', reason: 'still working', updated_at: new Date().toISOString(),
        }));
      }
      return ack;
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    try {
      await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 3_500 }))
        .rejects.toThrow('shutdown_rejected:worker-1:still working');
      expect(tmuxMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    } finally {
      monitorMocks.readShutdownAck.mockImplementation(readAck);
      tmuxMocks.killOwnedWorkerPane.mockReset();
      tmuxMocks.killOwnedWorkerPane.mockResolvedValue(undefined);
    }
  }, 30_000);

  it('honors a rejection written just past the deadline that is on disk by the final read', async () => {
    const teamName = 'shutdown-final-read-reject';
    await reserveFixtureInstance(teamName, repoDir);
    const attempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-1', '%78', { provider: 'grok' });
    const teamRoot = await writePromptModeWorkerConfig(teamName, attempt);
    const providerPid = (JSON.parse(readFileSync(attempt.startedPath, 'utf-8')) as { pid: number }).pid;
    tmuxMocks.killOwnedWorkerPane.mockClear();
    const timeoutMs = 1_000;
    // The wait's provider probe carries the real wait deadline (counted from the requests). The rejection lands
    // (and is stamped) only at a read once that deadline has passed, so no read of the wait before it can see it.
    const probeSpy = vi.spyOn(processUtilsModule, 'isProcessIdentityLive');
    const waitDeadline = (): number | undefined => probeSpy.mock.calls.find(([pid]) => pid === providerPid)?.[2];
    const readAck = monitorMocks.readShutdownAck.getMockImplementation()!;
    let rejectWrittenAt: number | undefined;
    monitorMocks.readShutdownAck.mockImplementation(async (...args: Parameters<typeof readAck>) => {
      const deadline = waitDeadline();
      if (rejectWrittenAt === undefined && deadline !== undefined && Date.now() >= deadline) {
        rejectWrittenAt = Date.now();
        writeFileSync(join(teamRoot, 'workers', 'worker-1', 'shutdown-ack.json'), JSON.stringify({
          status: 'reject', reason: 'still working', updated_at: new Date().toISOString(),
        }));
      }
      return readAck(...args);
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    try {
      await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs }))
        .rejects.toThrow('shutdown_rejected:worker-1:still working');
      expect(rejectWrittenAt).toBeGreaterThanOrEqual(waitDeadline()!);
      expect(tmuxMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    } finally {
      probeSpy.mockRestore();
      monitorMocks.readShutdownAck.mockImplementation(readAck);
      tmuxMocks.killOwnedWorkerPane.mockReset();
      tmuxMocks.killOwnedWorkerPane.mockResolvedValue(undefined);
    }
  }, 30_000);

  it('bounds the provider liveness probe of the ack wait by the wait deadline', async () => {
    const teamName = 'shutdown-probe-deadline';
    await reserveFixtureInstance(teamName, repoDir);
    const attempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-1', '%78', { provider: 'grok' });
    await writePromptModeWorkerConfig(teamName, attempt);
    const providerPid = (JSON.parse(readFileSync(attempt.startedPath, 'utf-8')) as { pid: number }).pid;
    const probeSpy = vi.spyOn(processUtilsModule, 'isProcessIdentityLive');
    const timeoutMs = 1_000;

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    const startedAt = Date.now();
    try {
      await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs }))
        .resolves.toEqual({ outcome: 'cleaned' });
      const finishedAt = Date.now();
      // The first probe of the provider is the wait's, and it carries the wait deadline (counted from the requests, after startedAt).
      const [waitProbe] = probeSpy.mock.calls.filter(([pid]) => pid === providerPid);
      expect(waitProbe?.[2]).toEqual(expect.any(Number));
      expect(waitProbe![2]).toBeGreaterThanOrEqual(startedAt + timeoutMs);
      expect(waitProbe![2]).toBeLessThanOrEqual(finishedAt);
    } finally {
      probeSpy.mockRestore();
    }
  }, 30_000);

  it('restores active lifecycle when a worker rejects normal shutdown before pane cleanup', async () => {
    tmuxMocks.killOwnedWorkerPane.mockClear();
    const teamName = 'shutdown-worker-rejected';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    const workerRoot = join(teamRoot, 'workers', 'worker-1');
    mkdirSync(workerRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 1, max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%77' }],
      created_at: new Date().toISOString(), tmux_session: `${teamName}:0`, lifecycle_state: 'active', state_revision: 4,
      next_task_id: 1,
    }));
    writeFileSync(join(workerRoot, 'shutdown-ack.json'), JSON.stringify({
      status: 'reject', reason: 'still working', updated_at: '2099-01-01T00:00:00.000Z',
    }));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 25 }))
      .rejects.toThrow('shutdown_rejected:worker-1:still working');

    const inbox = readFileSync(join(workerRoot, 'inbox.md'), 'utf8');
    expect(inbox).toContain('Accept: {"status":"accept","reason":"ok","updated_at":"<iso>"}');
    expect(inbox).toContain('Reject: {"status":"reject","reason":"still working","updated_at":"<iso>"}');
    expect(inbox).toContain('If you accept, exit your session');
    expect(inbox).toContain('If you reject, remain active for task work and mailbox instructions; do not exit because of this request');
    expect(inbox).not.toContain('Then exit your session.');
    expect(inbox).not.toContain('All tasks are complete.');
    expect(tmuxMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(tmuxMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.lifecycle_state).toBe('active');
    expect(persisted.state_revision).toBe(6);
    expect(persisted.active_recovery).toBeUndefined();
  });

  async function seedServiceTeam(teamName: string) {
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    writeFileSync(join(teamRoot, 'config.json'), JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 1, max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
      created_at: new Date().toISOString(), tmux_session: `${teamName}:0`, lifecycle_state: 'active', state_revision: 1,
      next_task_id: 1, service_descriptor: {
        schema_version: 1, service_generation: 1, service_attempt_id: 'launch',
        workspace_root: repoDir, leader_branch: 'feature', auto_merge_enabled: true, cadence_policy: 'worker-auto-commit-v1',
      },
    }));
    return (await readRevisionedTeamConfig(teamName, repoDir))!.config;
  }

  it('lets the service owner retry a thrown shutdown only after the first call has settled', async () => {
    const name = 'shutdown-owner-retry';
    const config = await seedServiceTeam(name);
    config.runtime_owner_epoch = publishOwnerEpoch(repoDir, name, 1);
    writeFileSync(join(fixtureTeamRoot(repoDir, name), 'config.json'), JSON.stringify(config));
    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    const retry = () => shutdownTeamV2(name, repoDir, { force: true, timeoutMs: 0 });
    monitorMocks.readShutdownAck.mockImplementationOnce(async () => {
      await expect(retry()).rejects.toThrow('shutdown_in_progress');
      throw new Error('interrupted_after_admission');
    });
    await expect(shutdownTeamV2(name, repoDir, { timeoutMs: 1_000 })).rejects.toThrow('interrupted_after_admission');
    expect((await readRevisionedTeamConfig(name, repoDir))?.config.lifecycle_state).toBe('shutting_down');
    await expect(retry()).resolves.toEqual({ outcome: 'cleaned' });
  });

  describe('with a live owner in another process', () => {
    let owner: ReturnType<typeof spawn>;

    beforeEach(() => {
      owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    });

    afterEach(() => {
      owner.kill('SIGKILL');
    });

    async function seedOwner(name: string, legacy: boolean): Promise<void> {
      const config = await seedServiceTeam(name);
      let record = publishOwnerEpoch(repoDir, name, 1, { pid: owner.pid });
      if (legacy) {
        // The record as versions without the shutdown mailbox write it.
        const { payload_hash: _hash, shutdown_mailbox: _mailbox, ...rest } = record;
        const unsigned = Object.fromEntries(Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1)));
        const payload_hash = createHash('sha256').update(JSON.stringify(unsigned)).digest('hex');
        record = { ...unsigned, payload_hash } as typeof record;
        writeFileSync(absPath(repoDir, TeamPaths.ownerEpoch(name, 1)), JSON.stringify(record));
      }
      config.runtime_owner_epoch = record;
      writeFileSync(join(fixtureTeamRoot(repoDir, name), 'config.json'), JSON.stringify(config));
    }

    it.each([true, false])('shuts down locally when an older owner cannot read the request (force: %s)', async (force) => {
      const name = 'shutdown-legacy-owner';
      await seedOwner(name, true);
      await seedServiceTeam('shutdown-without-owner');
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      // The worker has no launch record, so only a forced shutdown can clean up. A team without an owner ends the same way.
      const expected = force
        ? { outcome: 'cleaned' }
        : { outcome: 'preserved', reason: 'provider_cleanup_unverified', workers: ['worker-1'] };
      await expect(shutdownTeamV2('shutdown-without-owner', repoDir, { force, timeoutMs: 0 })).resolves.toEqual(expected);
      await expect(shutdownTeamV2(name, repoDir, { force, timeoutMs: 0 })).resolves.toEqual(expected);
      expect(existsSync(join(fixtureTeamRoot(repoDir, name), 'config.json'))).toBe(!force);
    }, 20_000);

    it('forwards the shutdown to a current owner without a strict start identity', async () => {
      const name = 'shutdown-current-owner';
      await seedOwner(name, false);
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const shutdown = shutdownTeamV2(name, repoDir, { timeoutMs: 0 });
      setTimeout(() => owner.kill('SIGKILL'), 1_000);
      await expect(shutdown).rejects.toThrow('runtime_owner_unavailable');
      expect((await readRevisionedTeamConfig(name, repoDir))?.config.lifecycle_state).toBe('active');
    }, 20_000);
  });

  it('honors a worker rejection across an interrupted graceful owner shutdown', async () => {
    const name = 'shutdown-owner-reject';
    const config = await seedServiceTeam(name);
    config.runtime_owner_epoch = publishOwnerEpoch(repoDir, name, 1);
    const root = fixtureTeamRoot(repoDir, name);
    writeFileSync(join(root, 'config.json'), JSON.stringify(config));
    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    const { runPersistentRecoveryOwnerLoop } = await import('../runtime-cli.js');
    monitorMocks.readShutdownAck.mockImplementationOnce(async () => {
      writeFileSync(join(root, 'workers', 'worker-1', 'shutdown-ack.json'), JSON.stringify({
        status: 'reject', reason: 'working', updated_at: new Date().toISOString(),
      }));
      throw new Error('interrupted_after_admission');
    });
    await expect(shutdownTeamV2(name, repoDir, { timeoutMs: 1000 })).rejects.toThrow('interrupted_after_admission');
    const retry = vi.fn(shutdownTeamV2);
    await runPersistentRecoveryOwnerLoop({ teamName: name, cwd: repoDir, instanceId: TEAM_INSTANCE_ID }, {
      shouldContinue: iteration => iteration === 0,
      shutdown: async (team, cwd, options) => { await retry(team, cwd, options); },
    });
    expect(retry).toHaveBeenCalledWith(name, repoDir, { instanceId: TEAM_INSTANCE_ID, force: false, timeoutMs: 1000, closedBy: 'runtime-exit' });
    expect((await readRevisionedTeamConfig(name, repoDir))?.config.lifecycle_state).toBe('active');
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('keeps forced shutdown pending past five seconds during recovery', async () => {
    const name = 'shutdown-during-recovery';
    const config = await seedServiceTeam(name);
    const child = join(repoDir, 'recovering-owner.cjs');
    writeFileSync(child, "process.once('message', input => process.send(input.attemptId)); setInterval(() => {}, 1000);");
    vi.stubEnv('OMC_RUNTIME_CLI_PATH', child);
    const checkOwnerFence = ownerEpoch.checkOwnerFence;
    const check = vi.spyOn(ownerEpoch, 'checkOwnerFence');
    try {
      await startServiceOwner(config, repoDir, {});
      const owner = config.runtime_owner_epoch!;
      const path = join(fixtureTeamRoot(repoDir, name), 'config.json');
      const current = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...current, active_recovery: {
        request_id: 'request', recovery_id: 'recovering', worker_name: 'worker-1', owner_epoch: owner.epoch,
        owner_nonce: owner.nonce, phase: 'reserved', state_revision: current.state_revision,
        created_at: current.created_at, updated_at: current.created_at,
      } }));
      const binding = createTeamInstanceBinding({ teamName: name, cwd: repoDir, instanceId: TEAM_INSTANCE_ID });
      vi.useFakeTimers({ toFake: ['Date'] });
      const fenceChecked = new Promise<void>(resolve => {
        check.mockImplementationOnce((...args) => {
          const fence = checkOwnerFence(...args);
          resolve();
          return fence;
        });
      });
      const retry = vi.fn(async () => ({ outcome: 'cleaned' as const }));
      const result = requestOwnerShutdown(binding, owner, { force: true, timeoutMs: 0 }, retry)();
      vi.setSystemTime(Date.now() + 6000);
      await Promise.race([fenceChecked, result]);
      expect(isProcessIdentityDead(owner)).toBe(false);
      expect(retry).not.toHaveBeenCalled();
      writeFileSync(path, JSON.stringify(current));
      process.kill(owner.pid, 'SIGTERM');
      await expect(result).resolves.toEqual({ outcome: 'cleaned' });
      expect(retry).toHaveBeenCalledOnce();
    } finally {
      check.mockRestore();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      const owner = config.runtime_owner_epoch;
      if (owner && currentProcessStartIdentity(owner.pid) === owner.process_started_at) process.kill(owner.pid, 'SIGKILL');
    }
  });

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('forces local cleanup of a stalled service owner only with a matching strict identity', async () => {
    const name = 'shutdown-stalled-owner';
    const config = await seedServiceTeam(name);
    const child = join(repoDir, 'stalled-owner.cjs');
    writeFileSync(child, `
      process.once('message', input => {
        process.send(input.attemptId);
        require('node:child_process').execFileSync('sh', ['-c', 'echo $$ > blocked.pid; exec sleep 20']);
      });
    `);
    vi.stubEnv('OMC_RUNTIME_CLI_PATH', child);
    try {
      await startServiceOwner(config, repoDir, {});
      const pid = await vi.waitFor(() => Number(readFileSync(join(repoDir, 'blocked.pid'), 'utf8')));
      const blocked = { pid, process_started_at: currentProcessStartIdentity(pid)! };
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const owner = config.runtime_owner_epoch!;
      const force = () => shutdownTeamV2(name, repoDir, { force: true, timeoutMs: 0 });
      const probe = vi.spyOn(ownerEpoch, 'observeProcessIdentity').mockReturnValue('unknown');
      try {
        await expect(force()).rejects.toThrow('runtime_owner_fence_lost');
        expect(isProcessIdentityDead(owner)).toBe(false);
        expect((await readRevisionedTeamConfig(name, repoDir))?.config.lifecycle_state).toBe('active');
      } finally {
        probe.mockRestore();
      }
      await expect(force()).resolves.toEqual({ outcome: 'cleaned' });
      expect(isProcessIdentityDead(owner)).toBe(true);
      expect(isProcessIdentityDead(blocked)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      const owner = config.runtime_owner_epoch;
      if (owner && currentProcessStartIdentity(owner.pid) === owner.process_started_at) process.kill(owner.pid, 'SIGKILL');
    }
  }, 30_000);

  it('does not roll back a shutdown fence owned by another concurrent invocation', async () => {
    const teamName = 'shutdown-concurrent-owner';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    const workerRoot = join(teamRoot, 'workers', 'worker-1');
    mkdirSync(workerRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    const now = new Date().toISOString();
    writeFileSync(configPath, JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 1, max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%77' }],
      created_at: now, tmux_session: `${teamName}:0`, lifecycle_state: 'shutting_down', state_revision: 5,
      shutdown_attempt: { nonce: 'force-owner', instance_id: TEAM_INSTANCE_ID, pid: process.pid, process_started_at: currentProcessStartIdentity(), state_revision: 5, created_at: now },
      next_task_id: 1,
    }));
    writeFileSync(join(workerRoot, 'shutdown-ack.json'), JSON.stringify({
      status: 'reject', reason: 'still working', updated_at: '2099-01-01T00:00:00.000Z',
    }));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 25 }))
      .rejects.toThrow('shutdown_in_progress');

    expect(tmuxMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.lifecycle_state).toBe('shutting_down');
    expect(persisted.state_revision).toBe(5);
    expect(persisted.shutdown_attempt.nonce).toBe('force-owner');
  });

  it('leaves an active team recoverable when the normal shutdown gate blocks', async () => {
    const teamName = 'shutdown-gate-blocked';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    const tasksRoot = join(teamRoot, 'tasks');
    mkdirSync(tasksRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      name: teamName, instance_id: TEAM_INSTANCE_ID, tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo', agent_type: 'claude', worker_launch_mode: 'interactive',
      worker_count: 1, max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: ['1'], pane_id: '%77' }],
      created_at: new Date().toISOString(), tmux_session: `${teamName}:0`, lifecycle_state: 'active', state_revision: 4,
      next_task_id: 2,
    }));
    writeFileSync(join(tasksRoot, 'task-1.json'), JSON.stringify({
      id: '1', subject: 'pending', description: 'must finish first', status: 'pending',
      owner: 'worker-1', blocked_by: [], depends_on: [], created_at: new Date().toISOString(), version: 1,
    }));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0 }))
      .rejects.toThrow('shutdown_gate_blocked:pending=1,blocked=0,in_progress=0,failed=0');

    expect(tmuxMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.lifecycle_state).toBe('active');
    expect(persisted.state_revision).toBe(4);
    expect(persisted.active_recovery).toBeUndefined();
  });

  it('commits the stopped fence when the post-cleanup Ralph summary cannot read tasks', async () => {
    const teamName = 'shutdown-ralph-summary-failure';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const tasksRoot = join(teamRoot, 'tasks');
    const worktree = createWorkerWorktree(teamName, 'worker-1', repoDir);
    writeFileSync(join(worktree.path, 'dirty.txt'), 'preserve for fence inspection\n', 'utf8');
    mkdirSync(tasksRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    const taskPath = join(tasksRoot, 'task-1.json');
    const launchAttempt = await prepareAcceptedLaunch(repoDir, teamName, 'worker-1', '%42');
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'executor',
        assigned_tasks: ['1'],
        pane_id: '%42',
        worker_cli: 'claude',
        launch_attempt_id: launchAttempt.attempt_id,
        launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] },
        working_dir: worktree.path,
        worktree_path: worktree.path,
        worktree_created: true,
        team_state_root: teamRoot,
      }],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      leader_pane_id: '%1',
      lifecycle_state: 'active',
      state_revision: 4,
      next_task_id: 2,
    }));
    writeFileSync(taskPath, JSON.stringify({
      id: '1',
      subject: 'complete',
      description: 'completed before shutdown',
      status: 'completed',
      version: 1,
      created_at: new Date().toISOString(),
    }));
    tmuxMocks.getWorkerLiveness
      .mockResolvedValueOnce('alive')
      .mockResolvedValueOnce('alive')
      .mockResolvedValueOnce('dead');
    tmuxMocks.killOwnedWorkerPane.mockImplementationOnce(async () => {
      writeFileSync(taskPath, '{corrupt task after pane cleanup', 'utf8');
    });

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, { timeoutMs: 0, ralph: true }))
      .resolves.toEqual({ outcome: 'preserved', reason: 'worktrees_preserved', workers: [] });

    const stoppedConfig = JSON.parse(readFileSync(configPath, 'utf8')) as {
      lifecycle_state?: string;
      shutdown_attempt?: unknown;
    };
    expect(stoppedConfig.lifecycle_state).toBe('stopped');
    expect(stoppedConfig.shutdown_attempt).toBeUndefined();
    expect(readFileSync(join(teamRoot, 'events.jsonl'), 'utf8'))
      .toContain('ralph_cleanup_summary_unavailable');
  });
  it('rejects a stale expected instance before any shutdown effects', async () => {
    const teamName = 'shutdown-stale-instance';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%88' }],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      next_task_id: 1,
    }));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, {
      timeoutMs: 0,
      force: true,
      instanceId: REPLACEMENT_INSTANCE_ID,
    })).rejects.toThrow('team_instance_mismatch');

    expect(tmuxMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(tmuxMocks.killTeamSession).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({
      instance_id: TEAM_INSTANCE_ID,
      lifecycle_state: 'active',
      state_revision: 1,
    });
  });

  it('adopts an interrupted ordinary shutdown only after positive owner death', async () => {
    const teamName = 'shutdown-dead-owner';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      tmux_window_owned: false,
      lifecycle_state: 'shutting_down',
      state_revision: 1,
      shutdown_attempt: {
        nonce: 'ordinary-interrupted',
        instance_id: TEAM_INSTANCE_ID,
        pid: 999999,
        // Must be a platform-shaped identity: isProcessIdentityDead() refuses to
        // treat a malformed identity as positive proof of death, so the tmux
        // server identity shape (`linux:<bootId>:<pid>`) would keep this
        // interrupted attempt "live" and block adoption.
        process_started_at: process.platform === 'darwin'
          ? 'darwin:1700000000:123456'
          : 'linux:424242',
        state_revision: 1,
        created_at: new Date().toISOString(),
      },
      next_task_id: 1,
    }));

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2(teamName, repoDir, {
      timeoutMs: 0,
      force: true,
      instanceId: TEAM_INSTANCE_ID,
    })).resolves.toEqual({ outcome: 'cleaned' });

    expect(existsSync(configPath)).toBe(false);
  });

  it('keeps a queued second shutdown behind final instance disposal', async () => {
    const teamName = 'shutdown-final-boundary';
    await reserveFixtureInstance(teamName, repoDir);
    const teamRoot = fixtureTeamRoot(repoDir, teamName);
    mkdirSync(teamRoot, { recursive: true });
    const configPath = join(teamRoot, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: teamName,
      tmux_window_owned: true,
      lifecycle_state: 'active',
      state_revision: 1,
      next_task_id: 1,
      leader_pane_id: '%1',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
    }));

    const originalDispose = teamInstanceModule.disposeTeamInstanceUnderLock;
    let releaseDispose!: () => void;
    let enteredDispose!: () => void;
    const disposeEntered = new Promise<void>(resolveEntered => { enteredDispose = resolveEntered; });
    const disposeGate = new Promise<void>(resolveGate => { releaseDispose = resolveGate; });
    let disposeReleased = false;
    let firstCompletion: Promise<unknown> | undefined;
    let secondCompletion: Promise<unknown> | undefined;
    const disposeSpy = vi.spyOn(teamInstanceModule, 'disposeTeamInstanceUnderLock')
      .mockImplementation(async (...args) => {
        enteredDispose();
        await disposeGate;
        return originalDispose(...args);
      });
    // Transparent spy: the real lock still runs; it only signals once the
    // second shutdown has actually attempted the shared lifecycle lock.
    const lifecycleLockPath = teamInstanceModule.teamInstanceLifecycleLockPath(repoDir, teamName);
    const originalLock = processIdentityLockModule.withProcessIdentityFileLock;
    let signalLockAttempt: (() => void) | undefined;
    let secondCallbackEntered = false;
    const lockSpy = vi.spyOn(processIdentityLockModule, 'withProcessIdentityFileLock')
      .mockImplementation((path, fn, timeoutMs) => {
        const notify = path === lifecycleLockPath ? signalLockAttempt : undefined;
        if (!notify) return originalLock(path, fn, timeoutMs);
        signalLockAttempt = undefined;
        const pending = originalLock(path, () => {
          secondCallbackEntered = true;
          return fn();
        }, timeoutMs);
        notify();
        return pending;
      });
    // Share one 20s race budget and reserve 5s for teardown under the suite's
    // 30s timeout, so a failing gate still reports its specific error.
    const raceDeadline = Date.now() + 20_000;
    const withinDeadline = async <T,>(promise: Promise<T>, label: string, deadline: number): Promise<T> => {
      const remainingMs = Math.max(0, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} not reached within ${Math.ceil(remainingMs / 1000)}s`)), remainingMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const first = shutdownTeamV2(teamName, repoDir, { force: true, timeoutMs: 0, instanceId: TEAM_INSTANCE_ID });
      let firstDone = false;
      const firstSettled = first.then(
        value => ({ status: 'resolved' as const, value }),
        error => ({ status: 'rejected' as const, error }),
      ).finally(() => { firstDone = true; });
      firstCompletion = firstSettled;
      const gateOrEarlyExit = await withinDeadline(Promise.race([
        disposeEntered.then(() => ({ status: 'entered' as const })),
        firstSettled,
      ]), 'final disposal gate', raceDeadline);
      if (gateOrEarlyExit.status === 'resolved') {
        throw new Error(`first shutdown completed before final disposal: ${JSON.stringify(gateOrEarlyExit.value)}`);
      }
      if (gateOrEarlyExit.status === 'rejected') throw gateOrEarlyExit.error;

      const secondLockAttempted = new Promise<void>(resolveAttempt => { signalLockAttempt = resolveAttempt; });
      let secondSettled = false;
      const second = shutdownTeamV2(teamName, repoDir, { force: true, timeoutMs: 0, instanceId: TEAM_INSTANCE_ID })
        .finally(() => { secondSettled = true; });
      secondCompletion = second.catch(() => undefined);
      await withinDeadline(Promise.race([
        secondLockAttempted,
        second.then(value => {
          throw new Error(`second shutdown settled before lifecycle lock attempt: ${JSON.stringify(value)}`);
        }),
      ]), 'second lifecycle lock attempt', raceDeadline);
      expect(secondCallbackEntered).toBe(false);
      expect(firstDone).toBe(false);
      expect(secondSettled).toBe(false);
      expect(existsSync(configPath)).toBe(true);
      expect(disposeSpy).toHaveBeenCalledTimes(1);

      disposeReleased = true;
      releaseDispose();
      await expect(first).resolves.toEqual({ outcome: 'cleaned' });
      await expect(second).resolves.toEqual({ outcome: 'cleaned' });
      expect(existsSync(configPath)).toBe(false);
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (!disposeReleased) {
        disposeReleased = true;
        releaseDispose();
      }
      lockSpy.mockRestore();
      disposeSpy.mockRestore();
      await withinDeadline(Promise.all([
        firstCompletion?.catch(() => undefined),
        secondCompletion,
      ]), 'shutdown drain', Date.now() + 5_000).catch(() => undefined);
    }
  });
});
