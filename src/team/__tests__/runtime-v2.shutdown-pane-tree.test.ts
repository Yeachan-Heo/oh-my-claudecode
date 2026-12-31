import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { isProcessAlive } from '../../platform/process-utils.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { resolveRuntimeCliPath } from '../runtime-owner-client.js';
import type { PaneTreeTermination } from '../tmux-session.js';
import { reserveTeamInstance } from '../team-instance.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { serializePaneTree } from '../pane-tree-read.js';
import {
  addToWorkerLaunchFencedCapture,
  awaitWorkerLaunchAcknowledgement,
  awaitWorkerLaunchProviderStarted,
  buildWorkerLaunchBootstrapSpec,
  prepareWorkerLaunchAttempt,
  runWorkerLaunchBootstrap,
  terminateWorkerLaunchProvider,
  withWorkerLaunchAttemptFence,
  type WorkerLaunchAttempt,
} from '../worker-launch-ack.js';

// The team shutdown loop reads the process tree of each worker pane before the first request to exit goes out (a worker that
// follows the request exits during the wait, and its pane's root with it), reads it once more before the launch fence is taken, a
// third time at the fence itself (the attempt is current and accepted and its retirement is recorded) right before the provider of
// the worker is terminated, and signals only after the fence is held and the provider is gone (opt-in
// through OMC_TEAM_KILL_PANE_TREE, checked inside the two tree functions, which are mocks here, and before the first and the third read). The
// launch records are real: the cases cover the call sites and their order around the requests and the fence, not the tree walk
// (see tmux-session.kill-pane-tree.test.ts).

const tmuxUtilsMocks = vi.hoisted(() => ({
  tmuxExecAsync: vi.fn(),
  tmuxCmdAsync: vi.fn(),
}));
const paneState = vi.hoisted(() => ({ killed: false, rootGone: false, events: [] as string[] }));
const tmuxSessionMocks = vi.hoisted(() => ({
  observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
  // The pane counts as alive until the shutdown loop kills it (or its root exits: rootGone).
  getOwnedWorkerLiveness: vi.fn(async (_ownership?: { paneId?: string }): Promise<'alive' | 'dead' | 'unknown'> => (paneState.killed || paneState.rootGone ? 'dead' : 'alive')),
  observeTeamSessionTargetPresence: vi.fn(async () => ({ kind: 'owned' as const })),
  workerPaneBelongsToOwnedProviderTarget: vi.fn(async () => true),
  killOwnedWorkerPane: vi.fn(async (_ownership?: { paneId?: string }): Promise<PaneTreeTermination> => {
    paneState.events.push('kill-pane');
    paneState.killed = true;
    return { outcome: 'exited', survivors: [] };
  }),
  capturePaneProcessTree: vi.fn<(identity: unknown, paneId: string) => Promise<unknown>>(async () => null),
  terminatePaneProcessTree: vi.fn<(tree: unknown) => Promise<PaneTreeTermination>>(async () => ({ outcome: 'exited', survivors: [] })),
  killTeamSession: vi.fn(async () => true),
}));

const TEAM_INSTANCE_ID = '55555555-5555-4555-8555-555555555555';
const FIXTURE_TREE = { panePid: 4_000_000, pids: [4_000_001], startIdentities: new Map([[4_000_001, 'start-4000001']]) };

vi.mock('../../cli/tmux-utils.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../cli/tmux-utils.js')>();
  return {
    ...actual,
    tmuxExecAsync: tmuxUtilsMocks.tmuxExecAsync,
    tmuxCmdAsync: tmuxUtilsMocks.tmuxCmdAsync,
  };
});

vi.mock('../tmux-session.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../tmux-session.js')>();
  return {
    ...actual,
    observeTmuxServerIdentity: tmuxSessionMocks.observeTmuxServerIdentity,
    getOwnedWorkerLiveness: tmuxSessionMocks.getOwnedWorkerLiveness,
    observeTeamSessionTargetPresence: tmuxSessionMocks.observeTeamSessionTargetPresence,
    workerPaneBelongsToOwnedProviderTarget: tmuxSessionMocks.workerPaneBelongsToOwnedProviderTarget,
    killOwnedWorkerPane: tmuxSessionMocks.killOwnedWorkerPane,
    capturePaneProcessTree: tmuxSessionMocks.capturePaneProcessTree,
    terminatePaneProcessTree: tmuxSessionMocks.terminatePaneProcessTree,
    killTeamSession: tmuxSessionMocks.killTeamSession,
  };
});

// The switch that decides whether a save that failed stops the closing: the real one unless a test sets it.
const paneTreeSwitchMocks = vi.hoisted(() => ({ captureRequired: null as boolean | null }));
vi.mock('../pane-tree-switch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../pane-tree-switch.js')>();
  return {
    ...actual,
    paneTreeCaptureRequired: (env?: NodeJS.ProcessEnv) => paneTreeSwitchMocks.captureRequired ?? actual.paneTreeCaptureRequired(env),
  };
});

async function writeJson(cwd: string, relativePath: string, value: unknown): Promise<void> {
  const fullPath = isAbsolute(relativePath) ? relativePath : join(cwd, relativePath);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, JSON.stringify(value, null, 2), 'utf-8');
}

/** The identity of this very process: the adoption of a pane proves the "server" against the process table. */
function ownProcessTmuxIdentity() {
  return {
    socket_path: '/tmp/omc-shutdown-pane-tree-test.sock',
    server_pid: process.pid,
    process_started_at: currentStrictProcessStartIdentity(process.pid) ?? 'unavailable',
  };
}

describe.skipIf(currentStrictProcessStartIdentity(process.pid) === null)('shutdownTeamV2 worker pane process tree', () => {
  let cwd = '';
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let originalStateDir: string | undefined;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalStateDir = process.env.OMC_STATE_DIR;
    cwd = await mkdtemp(join(tmpdir(), 'omc-runtime-v2-pane-tree-'));
    process.env.HOME = cwd;
    process.env.USERPROFILE = cwd;
    delete process.env.OMC_STATE_DIR;
    paneState.killed = false;
    paneState.rootGone = false;
    paneState.events.length = 0;
    tmuxUtilsMocks.tmuxExecAsync.mockReset();
    tmuxUtilsMocks.tmuxCmdAsync.mockReset();
    for (const mock of Object.values(tmuxSessionMocks)) mock.mockClear();
    // mockClear leaves the queue of mockImplementationOnce and mockRejectedValueOnce: an answer a test did not use must not reach the next one
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    tmuxSessionMocks.getOwnedWorkerLiveness.mockImplementation(async () => (paneState.killed || paneState.rootGone ? 'dead' : 'alive'));
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
      paneState.events.push('capture');
      return FIXTURE_TREE;
    });
    tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => {
      paneState.events.push('terminate');
      return { outcome: 'exited', survivors: [] };
    });

    // The pane membership proof lists the panes of the team window; the identity probe answers with this process.
    tmuxUtilsMocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args.includes('list-panes') ? '%1\n%2\n%3\n' : '',
      stderr: '',
    }));
    tmuxUtilsMocks.tmuxCmdAsync.mockImplementation(async (args: string[]) => ({
      stdout: args.includes('#{pid}') ? `${process.pid}\n` : '',
      stderr: '',
    }));
  });

  afterEach(async () => {
    paneTreeSwitchMocks.captureRequired = null;
    delete process.env.OMC_TEAM_KILL_PANE_TREE;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
    if (originalStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = originalStateDir;
    if (cwd) {
      await rm(cwd, { recursive: true, force: true });
      cwd = '';
    }
  });

  const reserve = (teamName: string): Promise<unknown> => reserveTeamInstance({ teamName, cwd, instanceId: TEAM_INSTANCE_ID });

  async function writeTeam(teamName: string, launchAttemptId: string): Promise<string> {
    const teamRoot = join(getOmcRoot(cwd), 'state', 'team', teamName);
    await writeJson(cwd, `${teamRoot}/config.json`, {
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%2',
        worker_cli: 'claude', launch_attempt_id: launchAttemptId,
        launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: process.execPath, args: [] },
      }],
      created_at: new Date().toISOString(),
      tmux_session: 'leader-session:0',
      tmux_server_identity: ownProcessTmuxIdentity(),
      tmux_window_owned: false,
      next_task_id: 1,
      leader_pane_id: '%1',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
    });
    return teamRoot;
  }

  function prepare(teamName: string, workerName = 'worker-1', paneId = '%2'): Promise<WorkerLaunchAttempt> {
    return prepareWorkerLaunchAttempt({
      cwd, teamName, workerName, paneId, instanceId: TEAM_INSTANCE_ID,
      provider: 'claude', runtimeCliPath: resolveRuntimeCliPath(), context: { kind: 'initial' },
    });
  }

  it('a dead pane (no ownership) reads no tree and signals nothing', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    tmuxSessionMocks.getOwnedWorkerLiveness.mockImplementation(async () => 'dead');
    await reserve('pane-tree-dead-team');
    await writeTeam('pane-tree-dead-team', '66666666-6666-4666-8666-666666666666');

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2('pane-tree-dead-team', cwd, { timeoutMs: 0 })).resolves.toMatchObject({
      outcome: 'preserved',
    });

    expect(tmuxSessionMocks.getOwnedWorkerLiveness).toHaveBeenCalled();
    expect(tmuxSessionMocks.capturePaneProcessTree).not.toHaveBeenCalled();
    expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
  });

  it('without a launch record the tree may be read but is never signalled, and the team is preserved', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    // An attempt id with no expected-launch record: loadWorkerLaunchAttempt finds nothing, the fence cannot be taken.
    await reserve('pane-tree-no-record-team');
    const teamRoot = await writeTeam('pane-tree-no-record-team', '66666666-6666-4666-8666-666666666666');

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2('pane-tree-no-record-team', cwd, { timeoutMs: 0 })).resolves.toMatchObject({
      outcome: 'preserved',
      reason: 'provider_cleanup_unverified',
    });
    // the tree was read but there is no launch attempt to save it with: no request to exit goes out
    expect(await exists(join(teamRoot, 'workers', 'worker-1', 'shutdown-request.json'))).toBe(false);

    expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
  });

  it('a launch attempt that was never accepted does not release the signals, and the team is preserved', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    await reserve('pane-tree-unaccepted-team');
    const attempt = await prepare('pane-tree-unaccepted-team');
    await writeTeam('pane-tree-unaccepted-team', attempt.attempt_id);

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    await expect(shutdownTeamV2('pane-tree-unaccepted-team', cwd, { timeoutMs: 0 })).resolves.toMatchObject({
      outcome: 'preserved',
      reason: 'provider_cleanup_unverified',
    });

    expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
  });

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  /** The tree of a worker's pane, told apart by the pane id, so a test can see which worker's tree was signalled. */
  const paneTree = (paneId: string) => {
    const pid = 4_100_000 + Number(paneId.slice(1));
    return { panePid: pid - 100_000, pids: [pid], startIdentities: new Map([[pid, `start-${pid}`]]) };
  };
  /** The team's panes are the leader (%1) and one pane per worker (%2 onwards): the membership proof lists them. */
  const listPanesOf = (workerCount: number): void => {
    const panes = Array.from({ length: workerCount + 1 }, (_, index) => `%${index + 1}\n`).join('');
    tmuxUtilsMocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args.includes('list-panes') ? panes : '',
      stderr: '',
    }));
  };

  async function writeTeamOf(teamName: string, attempts: WorkerLaunchAttempt[]): Promise<void> {
    const teamRoot = join(getOmcRoot(cwd), 'state', 'team', teamName);
    await writeJson(cwd, `${teamRoot}/config.json`, {
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: attempts.length,
      max_workers: 20,
      workers: attempts.map((attempt, index) => ({
        name: attempt.worker_name, index: index + 1, role: 'claude', assigned_tasks: [], pane_id: attempt.pane_id,
        worker_cli: 'claude', launch_attempt_id: attempt.attempt_id,
        launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: process.execPath, args: [] },
      })),
      created_at: new Date().toISOString(),
      tmux_session: 'leader-session:0',
      tmux_server_identity: ownProcessTmuxIdentity(),
      tmux_window_owned: false,
      next_task_id: 1,
      leader_pane_id: '%1',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
    });
  }

  /**
   * Runs `body` with one real provider per worker (worker-1 in pane %2, worker-2 in %3, ...), each launch attempt accepted and the team
   * config listing all of them. `body` gets the attempts with the pids of their providers. The providers are stopped afterwards.
   */
  async function withAcceptedProviders(
    teamName: string,
    workerCount: number,
    body: (providers: Array<{ attempt: WorkerLaunchAttempt; pid: number }>) => Promise<void>,
  ): Promise<void> {
    const attempts: WorkerLaunchAttempt[] = [];
    const providers: Array<{ attempt: WorkerLaunchAttempt; pid: number }> = [];
    const bootstraps: Promise<unknown>[] = [];
    listPanesOf(workerCount);
    await reserve(teamName);
    try {
      for (let index = 1; index <= workerCount; index += 1) {
        const attempt = await prepare(teamName, `worker-${index}`, `%${index + 1}`);
        attempts.push(attempt);
        bootstraps.push(runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
          attempt, [process.execPath, '-e', 'setInterval(()=>{},1000)'], cwd,
        )));
        await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
        await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 10_000, pollIntervalMs: 5 })).resolves.toBe(true);
        const started = JSON.parse(await readFile(attempt.startedPath, 'utf-8')) as { pid: number };
        providers.push({ attempt, pid: started.pid });
        await expect(withWorkerLaunchAttemptFence(attempt, async () => isProcessAlive(started.pid))).resolves.toEqual({ ok: true, value: true });
      }
      await writeTeamOf(teamName, attempts);
      await body(providers);
    } finally {
      for (const { attempt } of providers) await terminateWorkerLaunchProvider(attempt, 2_000).catch(() => false);
      await Promise.all(bootstraps.map((bootstrap) => bootstrap.catch(() => undefined)));
      for (const { pid } of providers) {
        await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), { timeout: 2_000, interval: 20 });
      }
    }
  }

  /**
   * Runs `body` with a real provider whose launch attempt is accepted, so the shutdown loop reaches the cleanup callback and its fence;
   * the provider is stopped and reaped afterwards. `body` gets the team root and the pid and process group of the provider.
   */
  async function withAcceptedProvider(
    teamName: string,
    body: (teamRoot: string, provider: { pid: number }, attempt: WorkerLaunchAttempt) => Promise<void>,
  ): Promise<void> {
    let attempt: WorkerLaunchAttempt | undefined;
    let bootstrap: Promise<unknown> | undefined;
    let providerPid = 0;
    let providerGroup: number | undefined;
    await reserve(teamName);
    try {
      attempt = await prepare(teamName);
      bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
        attempt, [process.execPath, '-e', 'setInterval(()=>{},1000)'], cwd,
      ));
      await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 10_000, pollIntervalMs: 5 })).resolves.toBe(true);
      const started = JSON.parse(await readFile(attempt.startedPath, 'utf-8')) as { pid: number; process_group_id?: number };
      providerPid = started.pid;
      providerGroup = started.process_group_id;
      // Publication precedes the bootstrap's final handoff checks: wait for its fence before shutting the team down.
      await expect(withWorkerLaunchAttemptFence(attempt, async () => isProcessAlive(providerPid))).resolves.toEqual({ ok: true, value: true });
      const teamRoot = await writeTeam(teamName, attempt.attempt_id);
      await body(teamRoot, { pid: providerPid }, attempt);
      await bootstrap;
    } finally {
      if (attempt) await terminateWorkerLaunchProvider(attempt, 2_000).catch(() => false);
      if (bootstrap) await bootstrap.catch(() => undefined);
      if (providerPid > 0) {
        await vi.waitFor(() => {
          expect(isProcessAlive(providerPid)).toBe(false);
          if (providerGroup !== undefined) {
            expect(() => process.kill(-providerGroup!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
          }
        }, { timeout: 2_000, interval: 20 });
      }
    }
  }

  const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

  it('reads the tree before the request to exit and again twice while the provider runs, and signals after the provider is terminated, before the pane is killed', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const teamName = 'pane-tree-accepted-team';
    await withAcceptedProvider(teamName, async (teamRoot, provider) => {
      const requestFile = join(teamRoot, 'workers', 'worker-1', 'shutdown-request.json');
      const requestWrittenAtCapture: boolean[] = [];
      let providerAliveAtCapture: boolean | undefined;
      let providerAliveAtTerminate: boolean | undefined;
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
        paneState.events.push('capture');
        requestWrittenAtCapture.push(await exists(requestFile));
        providerAliveAtCapture = isProcessAlive(provider.pid);
        return FIXTURE_TREE;
      });
      tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => {
        paneState.events.push('terminate');
        providerAliveAtTerminate = isProcessAlive(provider.pid);
        return { outcome: 'exited', survivors: [] };
      });

      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await shutdownTeamV2(teamName, cwd, { timeoutMs: 0, force: true });

      expect(paneState.events).toEqual(['capture', 'capture', 'capture', 'terminate', 'terminate', 'terminate', 'kill-pane']);
      expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenCalledTimes(3);
      for (const nth of [1, 2, 3]) expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenNthCalledWith(nth, ownProcessTmuxIdentity(), '%2');
      // the first read comes before the request to exit, the second and the third after it; all while the provider runs
      expect(requestWrittenAtCapture).toEqual([false, true, true]);
      expect(providerAliveAtCapture).toBe(true);
      expect(tmuxSessionMocks.terminatePaneProcessTree).toHaveBeenCalledTimes(3);
      for (const nth of [1, 2, 3]) expect(tmuxSessionMocks.terminatePaneProcessTree).toHaveBeenNthCalledWith(nth, FIXTURE_TREE);
      // The order that matters: the trees are read while the provider is alive and signalled once it is gone.
      expect(providerAliveAtTerminate).toBe(false);
    });
  }, 60_000);

  it('a failure of the read before the requests does not hold up the shutdown: the read before the launch fence still signals', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    await withAcceptedProvider('pane-tree-early-failure-team', async () => {
      tmuxSessionMocks.capturePaneProcessTree
        .mockRejectedValueOnce(new Error('tmux went away'))
        .mockImplementation(async () => FIXTURE_TREE);
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await shutdownTeamV2('pane-tree-early-failure-team', cwd, { timeoutMs: 0, force: true });
      expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenCalledTimes(3);
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([null, FIXTURE_TREE, FIXTURE_TREE]);
    });
  }, 60_000);

  // A descendant the worker starts after the read before the launch fence (the reads were taken, then the shutdown waited for the lock of
  // the launch attempt, say) is in neither of them, and is reparented once the provider is terminated, so a read taken after that does
  // not find it either: the read at the fence, with the provider still alive, is the one that names it.
  it('signals a descendant started after the read before the fence: it is read at the fence, before the provider is terminated', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const startedLater = { panePid: 4_000_000, pids: [4_000_001, 4_000_002], startIdentities: new Map([[4_000_001, 'start-4000001'], [4_000_002, 'start-4000002']]) };
    await withAcceptedProvider('pane-tree-fence-team', async (_teamRoot, provider, attempt) => {
      const retiredAtCapture: boolean[] = [];
      const providerAliveAtCapture: boolean[] = [];
      let providerAliveAtTerminate: boolean | undefined;
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
        paneState.events.push('capture');
        // the retirement is recorded under the fence, right before the provider is terminated
        const retired = await exists(`${attempt.decisionPath}.retired`);
        retiredAtCapture.push(retired);
        providerAliveAtCapture.push(isProcessAlive(provider.pid));
        return retired ? startedLater : FIXTURE_TREE;
      });
      tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => {
        paneState.events.push('terminate');
        providerAliveAtTerminate = isProcessAlive(provider.pid);
        return { outcome: 'exited', survivors: [] };
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await shutdownTeamV2('pane-tree-fence-team', cwd, { timeoutMs: 0, force: true });

      expect(retiredAtCapture).toEqual([false, false, true]);
      expect(providerAliveAtCapture).toEqual([true, true, true]);
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([FIXTURE_TREE, FIXTURE_TREE, startedLater]);
      expect(providerAliveAtTerminate).toBe(false);
      expect(paneState.events).toEqual(['capture', 'capture', 'capture', 'terminate', 'terminate', 'terminate', 'kill-pane']);
    });
  }, 60_000);

  // A pane that has left the window of the team after the first two reads (and may have been repurposed) is not read at the fence: the read
  // stands behind the proof of membership that precedes the kill of the pane, so none of its processes is signalled on the strength of it.
  it('reads no tree at the fence of a pane that left the window of the team after the earlier reads, and signals only the earlier trees', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    await withAcceptedProvider('pane-tree-moved-team', async () => {
      let reads = 0;
      // the pane leaves right after the proof that follows the second read (a read is judged by a proof before and one after it), so the
      // second read stands and the proof before the read at the fence is the first to see it gone
      let leavesAfterNextProof = false;
      let left = false;
      tmuxUtilsMocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
        const listed = left ? '%1\n%3\n' : '%1\n%2\n%3\n';
        if (args.includes('list-panes') && leavesAfterNextProof) {
          leavesAfterNextProof = false;
          left = true;
        }
        return { stdout: args.includes('list-panes') ? listed : '', stderr: '' };
      });
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
        paneState.events.push('capture');
        if (++reads === 2) leavesAfterNextProof = true;
        return FIXTURE_TREE;
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await shutdownTeamV2('pane-tree-moved-team', cwd, { timeoutMs: 0, force: true });

      expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenCalledTimes(2);
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([FIXTURE_TREE, FIXTURE_TREE]);
    });
  }, 60_000);

  it('a failed read at the fence does not hold up the shutdown: the earlier trees are signalled and the pane is killed', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    await withAcceptedProvider('pane-tree-fence-failure-team', async () => {
      tmuxSessionMocks.capturePaneProcessTree
        .mockImplementationOnce(async () => FIXTURE_TREE)
        .mockImplementationOnce(async () => FIXTURE_TREE)
        .mockRejectedValueOnce(new Error('tmux went away'));
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2('pane-tree-fence-failure-team', cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({ outcome: 'cleaned' });
      expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenCalledTimes(3);
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([FIXTURE_TREE, FIXTURE_TREE]);
      expect(tmuxSessionMocks.killOwnedWorkerPane).toHaveBeenCalledTimes(1);
    });
  }, 60_000);

  // A descendant that survives its termination is named once for the worker, after all of its trees are terminated, and the team's shutdown
  // outcome is the same as when every descendant ends.
  it('warns once for a worker whose descendant survives, and the shutdown outcome does not change', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    // This process is alive for as long as the test runs, so the warning keeps it as a survivor.
    const survivor = process.pid;
    tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => ({ outcome: 'unverifiable', survivors: [survivor] }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await withAcceptedProvider('pane-tree-survivor-team', async () => {
        const { shutdownTeamV2 } = await import('../runtime-v2.js');
        await expect(shutdownTeamV2('pane-tree-survivor-team', cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({ outcome: 'cleaned' });
      });
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.length).toBeGreaterThan(1);
      const survivorWarnings = warn.mock.calls.filter(([message]) => String(message).includes('may still be running'));
      expect(survivorWarnings).toHaveLength(1);
      expect(String(survivorWarnings[0]?.[0])).toContain(`${survivor}`);
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  // A descendant that only the kill of the pane reports as surviving is named for its worker too: the pane's result joins the trees' results.
  it('warns for a worker whose descendant survives only the kill of its pane', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    // This process is alive for as long as the test runs, so the warning keeps it as a survivor.
    const survivor = process.pid;
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementationOnce(async () => {
      paneState.events.push('kill-pane');
      paneState.killed = true;
      return { outcome: 'unverifiable', survivors: [survivor] };
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await withAcceptedProvider('pane-kill-survivor-team', async () => {
        const { shutdownTeamV2 } = await import('../runtime-v2.js');
        await expect(shutdownTeamV2('pane-kill-survivor-team', cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({ outcome: 'cleaned' });
      });
      const survivorWarnings = warn.mock.calls.filter(([message]) => String(message).includes('may still be running'));
      expect(survivorWarnings).toHaveLength(1);
      expect(String(survivorWarnings[0]?.[0])).toContain('worker-1');
      expect(String(survivorWarnings[0]?.[0])).toContain(`${survivor}`);
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  // The tree read at the fence is persisted with the retirement before the provider is terminated. A shutdown that ends after the provider is gone
  // and before the pane is confirmed gone is retried, and its read at the fence then finds nothing below the pane's root: the descendants that
  // left the provider's process group are named only by the capture the first run persisted.
  it('a shutdown retried after the provider was terminated signals the tree the first run read at the fence', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    await withAcceptedProvider('pane-tree-retry-team', async () => {
      let providerGone = false;
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => (providerGone ? null : FIXTURE_TREE));
      tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => {
        providerGone = true;
        return { outcome: 'exited', survivors: [] };
      });
      // the pane stays alive after the kill: the first shutdown ends preserved, with the provider terminated and the tree signalled
      tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(async () => ({ outcome: 'exited', survivors: [] }));
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2('pane-tree-retry-team', cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({ outcome: 'preserved' });
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([FIXTURE_TREE, FIXTURE_TREE, FIXTURE_TREE]);

      tmuxSessionMocks.terminatePaneProcessTree.mockClear();
      tmuxSessionMocks.capturePaneProcessTree.mockClear();
      tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(async () => {
        paneState.killed = true;
        return { outcome: 'exited', survivors: [] };
      });
      await shutdownTeamV2('pane-tree-retry-team', cwd, { timeoutMs: 0, force: true });

      // the provider is gone: the reads of the retry find no tree below the pane's root; the one persisted by the first run is signalled
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(FIXTURE_TREE);
      expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenCalledTimes(3); // the two reads before the fence, and the one at the fence, which finds the provider gone; the persisted capture is used as well
    });
  }, 60_000);

  // The pane's root exits during the wait, so the read at the fence finds nothing and the trees read before it are the only identity sets there are. They
  // are persisted with the retirement: a shutdown retried after the provider was terminated cannot read them again from a dead pane.
  it('a shutdown retried after the provider was terminated signals the trees read before the fence when the fence read found nothing', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    await withAcceptedProvider('pane-tree-early-retry-team', async () => {
      let reads = 0;
      let retry = false;
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => (retry || ++reads > 2 ? null : FIXTURE_TREE)); // the two reads before the fence see it; the fence does not
      tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(async () => ({ outcome: 'exited', survivors: [] }));
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2('pane-tree-early-retry-team', cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({ outcome: 'preserved' });

      retry = true;
      tmuxSessionMocks.terminatePaneProcessTree.mockClear();
      tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(async () => {
        paneState.killed = true;
        return { outcome: 'exited', survivors: [] };
      });
      await shutdownTeamV2('pane-tree-early-retry-team', cwd, { timeoutMs: 0, force: true });

      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(FIXTURE_TREE);
    });
  }, 60_000);

  it('without OMC_TEAM_KILL_PANE_TREE no tree is read, not even the proof of membership that precedes a read, and none is signalled', async () => {
    await withAcceptedProvider('pane-tree-off-team', async () => {
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await shutdownTeamV2('pane-tree-off-team', cwd, { timeoutMs: 0, force: true });
      expect(tmuxSessionMocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([null, null]);
    });
  }, 60_000);

  // The pane's root exits while the leader waits: its worker followed the request to exit (or the wait ends by its deadline and the
  // root is gone anyway). A read taken after the wait finds a dead pane and no tree, but the read before the requests has it.
  it.each<[string, { timeoutMs: number; force?: boolean }, boolean]>([
    ['ordinary shutdown, the worker acknowledges and exits', { timeoutMs: 8_000 }, true],
    ['forced shutdown, the worker exits and never acknowledges (the wait ends at its deadline)', { timeoutMs: 100, force: true }, false],
    ['ordinary shutdown, the worker exits and the acknowledgement never comes (the wait ends at its deadline)', { timeoutMs: 100 }, false],
  ])('signals the tree read before the requests when the pane root exits during the wait: %s', async (_what, options, acknowledges) => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const teamName = `pane-tree-exit-${acknowledges ? 'ack' : options.force ? 'force' : 'deadline'}`;
    await withAcceptedProvider(teamName, async (teamRoot, _provider, attempt) => {
      const workerDir = join(teamRoot, 'workers', 'worker-1');
      // the first read sees the live pane; once the root has exited the pane is dead and a later read returns no tree
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
        paneState.events.push('capture');
        return paneState.rootGone ? null : FIXTURE_TREE;
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const shutdown = shutdownTeamV2(teamName, cwd, options);
      await vi.waitFor(async () => expect(await exists(join(workerDir, 'shutdown-request.json'))).toBe(true), { timeout: 10_000, interval: 10 });
      // the tree read before the request is on disk once the request is out: a leader interrupted from here on has lost nothing, whatever
      // the worker does next
      const persisted = JSON.parse(await readFile(`${attempt.decisionPath}.retired.fenced-capture`, 'utf8')) as { capture: unknown[] };
      expect(persisted.capture).toEqual([{ panePid: FIXTURE_TREE.panePid, pids: FIXTURE_TREE.pids, startIdentities: [...FIXTURE_TREE.startIdentities] }]);
      paneState.rootGone = true;
      if (acknowledges) {
        await writeJson(cwd, join(workerDir, 'shutdown-ack.json'), { status: 'accept', reason: 'ok', updated_at: new Date().toISOString() });
      }
      await shutdown;

      // the wait reads the pane again (the same tree: held once, signalled once); only the order of the first read and the signals is fixed
      expect(paneState.events[0]).toBe('capture');
      expect(paneState.events.filter((event) => event !== 'capture')).toEqual(['terminate', 'terminate']);
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([FIXTURE_TREE, null]);
      expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    });
  }, 60_000);

  // A worker that is waited for goes on running until it exits. A descendant it starts in that window, and then exits with, is in neither the
  // read before the requests nor a read after the wait: the wait reads the pane as well, and saves what it finds.
  it('reads the pane again while the workers are waited for and signals and persists a descendant started before the worker exited', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const startedLater = { panePid: 4_000_000, pids: [4_000_001, 4_000_002], startIdentities: new Map([[4_000_001, 'start-4000001'], [4_000_002, 'start-4000002']]) };
    await withAcceptedProvider('pane-tree-wait-team', async (teamRoot, _provider, attempt) => {
      const workerDir = join(teamRoot, 'workers', 'worker-1');
      let reads = 0;
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
        if (paneState.rootGone) return null;
        return ++reads === 1 ? FIXTURE_TREE : startedLater;
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const shutdown = shutdownTeamV2('pane-tree-wait-team', cwd, { timeoutMs: 30_000 }); // no acknowledgement yet: only the wait can have read the pane again
      const captureFile = `${attempt.decisionPath}.retired.fenced-capture`;
      await vi.waitFor(async () => {
        const saved = JSON.parse(await readFile(captureFile, 'utf8')) as { capture: unknown[] };
        expect(saved.capture).toHaveLength(2); // the read before the requests and the one of the wait
      }, { timeout: 8_000, interval: 10 });
      paneState.rootGone = true; // the worker exits with the descendant it started meanwhile
      await writeJson(cwd, join(workerDir, 'shutdown-ack.json'), { status: 'accept', reason: 'ok', updated_at: new Date().toISOString() });
      await shutdown;

      const signalled = tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0]);
      expect(signalled).toContainEqual(FIXTURE_TREE);
      expect(signalled).toContainEqual(startedLater);
    });
  }, 60_000);

  // A tree that cannot be written to disk before the requests to exit is in memory only: a worker that follows the request exits, and a
  // leader interrupted after that has nothing to signal on the retry. No request goes out; the shutdown is preserved for a retry.
  it('sends no request to exit and preserves the shutdown when the tree read before the requests cannot be saved', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    await withAcceptedProvider('pane-tree-unsaved-team', async (teamRoot, _provider, attempt) => {
      // a directory in the place of the capture file: it cannot be read as a capture or replaced by one
      await mkdir(join(`${attempt.decisionPath}.retired.fenced-capture`, 'occupied'), { recursive: true });
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => FIXTURE_TREE);
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2('pane-tree-unsaved-team', cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({
        outcome: 'preserved',
        reason: 'provider_cleanup_unverified',
        workers: ['worker-1'],
      });
      expect(await exists(join(teamRoot, 'workers', 'worker-1', 'shutdown-request.json'))).toBe(false);
      expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
      expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      await terminateWorkerLaunchProvider(attempt, 2_000); // the shutdown left the provider running; the helper waits for it to end
    });
  }, 60_000);

  // A shutdown that a worker rejects ends with the workers running and no provider terminated: what was saved for the cleanup that did not
  // happen is removed, and a later shutdown with the switch off signals nothing, whatever an earlier run saved.
  it('removes the saved pane trees when a worker rejects the shutdown', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    await withAcceptedProvider('pane-tree-rejected-team', async (teamRoot, _provider, attempt) => {
      const workerDir = join(teamRoot, 'workers', 'worker-1');
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => FIXTURE_TREE);
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const shutdown = shutdownTeamV2('pane-tree-rejected-team', cwd, { timeoutMs: 8_000 });
      const captureFile = `${attempt.decisionPath}.retired.fenced-capture`;
      await vi.waitFor(async () => expect(await exists(captureFile)).toBe(true), { timeout: 8_000, interval: 10 });
      await writeJson(cwd, join(workerDir, 'shutdown-ack.json'), { status: 'reject', reason: 'still working', updated_at: new Date().toISOString() });
      await expect(shutdown).rejects.toThrow(/shutdown_rejected/);
      expect(await exists(captureFile)).toBe(false);
      await terminateWorkerLaunchProvider(attempt, 2_000);
    });
  }, 60_000);

  // The workers do not all answer alike: one that accepts exits (its pane may be gone by the time another one's rejection ends the shutdown),
  // and one that has not answered yet may exit later; what either had started is then recorded in its saved capture only. Only the capture
  // of the worker that rejected, which goes on, is removed.
  it.each<[string, boolean]>([['accepted', true], ['has not answered', false]])('keeps the saved pane tree of a worker that %s the shutdown when another worker rejects it', async (_what, answers) => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const teamName = 'pane-tree-mixed-team';
    await reserve(teamName);
    const leaving = await prepare(teamName);
    const rejecting = await prepare(teamName, 'worker-2', '%3');
    const teamRoot = await writeTeam(teamName, leaving.attempt_id);
    const written = JSON.parse(await readFile(join(teamRoot, 'config.json'), 'utf8')) as { workers: Array<Record<string, unknown>> };
    written.workers.push({ ...written.workers[0], name: 'worker-2', index: 2, pane_id: '%3', launch_attempt_id: rejecting.attempt_id });
    await writeJson(cwd, join(teamRoot, 'config.json'), { ...written, worker_count: 2 });
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => FIXTURE_TREE);
    const leavingCapture = `${leaving.decisionPath}.retired.fenced-capture`;
    const rejectingCapture = `${rejecting.decisionPath}.retired.fenced-capture`;

    const { shutdownTeamV2 } = await import('../runtime-v2.js');
    const shutdown = shutdownTeamV2(teamName, cwd, { timeoutMs: 8_000 });
    // both requests are out (and so both trees are saved) before the answers are written: an answer older than its request is stale
    await vi.waitFor(async () => {
      expect(await exists(join(teamRoot, 'workers', 'worker-1', 'shutdown-request.json'))).toBe(true);
      expect(await exists(join(teamRoot, 'workers', 'worker-2', 'shutdown-request.json'))).toBe(true);
    }, { timeout: 10_000, interval: 10 });
    expect(await exists(leavingCapture)).toBe(true);
    expect(await exists(rejectingCapture)).toBe(true);
    if (answers) await writeJson(cwd, join(teamRoot, 'workers', 'worker-1', 'shutdown-ack.json'), { status: 'accept', reason: 'ok', updated_at: new Date().toISOString() });
    await writeJson(cwd, join(teamRoot, 'workers', 'worker-2', 'shutdown-ack.json'), { status: 'reject', reason: 'still working', updated_at: new Date().toISOString() });
    await expect(shutdown).rejects.toThrow(/shutdown_rejected:worker-2:still working/);

    const kept = JSON.parse(await readFile(leavingCapture, 'utf8')) as { capture: unknown[] };
    expect(kept.capture).toEqual([serializePaneTree(FIXTURE_TREE)]);
    expect(await exists(rejectingCapture)).toBe(false);
  }, 60_000);

  // Each termination of a tree takes its time here: a descendant that ignores SIGTERM ends only after its grace period. Closing the workers one
  // after another takes the sum of their times; closing them together takes about the longest of them.
  it('closes four workers whose descendants ignore SIGTERM in under 9 s', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const teamName = 'pane-tree-four-workers-team';
    await withAcceptedProviders(teamName, 4, async () => {
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async (_identity, paneId) => paneTree(paneId));
      tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => {
        paneState.events.push('terminate');
        await sleep(1_500);
        return { outcome: 'exited', survivors: [] };
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const started = Date.now();
      await expect(shutdownTeamV2(teamName, cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({ outcome: 'cleaned' });
      expect(Date.now() - started).toBeLessThan(9_000);
      for (const paneId of ['%2', '%3', '%4', '%5']) {
        expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(paneTree(paneId));
      }
    });
  }, 60_000);

  it('closes six workers whose descendants exit on SIGTERM in under 5 s', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const teamName = 'pane-tree-six-workers-team';
    await withAcceptedProviders(teamName, 6, async () => {
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async (_identity, paneId) => paneTree(paneId));
      tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => {
        paneState.events.push('terminate');
        await sleep(600);
        return { outcome: 'exited', survivors: [] };
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const started = Date.now();
      await expect(shutdownTeamV2(teamName, cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({ outcome: 'cleaned' });
      expect(Date.now() - started).toBeLessThan(5_000);
      for (const paneId of ['%2', '%3', '%4', '%5', '%6', '%7']) {
        expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(paneTree(paneId));
      }
    });
  }, 60_000);

  it('a worker whose closing throws does not stop the others, and its error is thrown once they are all closed', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const teamName = 'pane-tree-one-fails-team';
    await withAcceptedProviders(teamName, 3, async (providers) => {
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async (_identity, paneId) => paneTree(paneId));
      // the liveness of worker-2's pane cannot be read: its closing throws, after the reads that come before it
      tmuxSessionMocks.getOwnedWorkerLiveness.mockImplementation(async (ownership) => {
        if (ownership?.paneId === '%3') throw new Error('liveness unreadable for worker-2');
        return paneState.killed || paneState.rootGone ? 'dead' : 'alive';
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2(teamName, cwd, { timeoutMs: 0, force: true })).rejects.toThrow('liveness unreadable for worker-2');

      // worker-1 and worker-3 were closed all the same: their providers are gone and their trees were signalled
      for (const index of [0, 2]) {
        await vi.waitFor(() => expect(isProcessAlive(providers[index]!.pid)).toBe(false), { timeout: 2_000, interval: 20 });
        expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(paneTree(`%${index + 2}`));
      }
    });
  }, 60_000);

  it('lists the workers whose panes stay alive in config order, whichever of them is closed first', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const teamName = 'pane-tree-order-team';
    const alivePanes = new Set(['%2', '%4']);
    await withAcceptedProviders(teamName, 4, async () => {
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async (_identity, paneId) => paneTree(paneId));
      tmuxSessionMocks.getOwnedWorkerLiveness.mockImplementation(async (ownership) => {
        if (alivePanes.has(ownership?.paneId ?? '')) return 'alive';
        return paneState.killed || paneState.rootGone ? 'dead' : 'alive';
      });
      // worker-1's pane is closed last: worker-3 (also alive) finishes before it
      tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(async (ownership) => {
        if (ownership?.paneId === '%2') await sleep(300);
        paneState.events.push('kill-pane');
        paneState.killed = true;
        return { outcome: 'exited', survivors: [] };
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await expect(shutdownTeamV2(teamName, cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({
        outcome: 'preserved',
        reason: 'worker_panes_alive',
        workers: ['worker-1', 'worker-3'],
      });
    });
  }, 60_000);

  it('goes on with the tree in memory, and warns, when its save fails and the switch does not require it, at the early read and at the fence', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    paneTreeSwitchMocks.captureRequired = false;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await withAcceptedProvider('pane-tree-unsaved-continues-team', async (_teamRoot, _provider, attempt) => {
        // the capture cannot be written: its path is a directory
        await mkdir(join(`${attempt.decisionPath}.retired.fenced-capture`, 'occupied'), { recursive: true });
        const { shutdownTeamV2 } = await import('../runtime-v2.js');
        await expect(shutdownTeamV2('pane-tree-unsaved-continues-team', cwd, { timeoutMs: 0, force: true })).resolves.toMatchObject({ outcome: 'cleaned' });
        expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(FIXTURE_TREE);
      });
      expect(warn.mock.calls.map(([message]) => String(message))).toContain('[OMC] The process list of worker-1 could not be saved; closing continues.');
    } finally {
      warn.mockRestore();
    }
  }, 60_000);

  it('signals no saved tree when the switch is off, and the saved capture is not used', async () => {
    await withAcceptedProvider('pane-tree-switch-off-team', async (_teamRoot, _provider, attempt) => {
      await expect(addToWorkerLaunchFencedCapture(attempt, [serializePaneTree(FIXTURE_TREE)])).resolves.toBe(true); // left by an earlier run with the switch on
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      await shutdownTeamV2('pane-tree-switch-off-team', cwd, { timeoutMs: 0, force: true });
      expect(tmuxSessionMocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0]).filter(Boolean)).toEqual([]);
    });
  }, 60_000);

  // A tree read while the workers are waited for may fail to be written (the capture file is in the way, say). The requests are out by then:
  // the tree is written again at the next read, and when the worker acknowledges and exits before that, it is carried to the fence in memory,
  // signalled, and written with the fence's own capture, not dropped by a rollback.
  it('writes a tree read during the wait again at the next read when the first write failed', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const startedLater = { panePid: 4_000_000, pids: [4_000_001, 4_000_002], startIdentities: new Map([[4_000_001, 'start-4000001'], [4_000_002, 'start-4000002']]) };
    await withAcceptedProvider('pane-tree-rewrite-team', async (teamRoot, _provider, attempt) => {
      const workerDir = join(teamRoot, 'workers', 'worker-1');
      const captureFile = `${attempt.decisionPath}.retired.fenced-capture`;
      let reads = 0;
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
        reads += 1;
        if (reads === 1) return FIXTURE_TREE; // before the requests
        if (reads === 2) { // the first read of the wait: the capture file is in the way when it is written
          await rm(captureFile, { force: true });
          await mkdir(join(captureFile, 'occupied'), { recursive: true });
        }
        if (reads === 3) await rm(captureFile, { recursive: true, force: true }); // the way is clear again at the next read
        return startedLater;
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const shutdown = shutdownTeamV2('pane-tree-rewrite-team', cwd, { timeoutMs: 30_000 });
      await vi.waitFor(async () => {
        const saved = JSON.parse(await readFile(captureFile, 'utf8')) as { capture: unknown[] };
        expect(saved.capture).toHaveLength(2);
      }, { timeout: 15_000, interval: 20 });
      await writeJson(cwd, join(workerDir, 'shutdown-ack.json'), { status: 'accept', reason: 'ok', updated_at: new Date().toISOString() });
      await shutdown;
    });
  }, 60_000);

  it('closes a team without force through the wait for the worker to answer, with the switch off, and closes its pane', async () => {
    delete process.env.OMC_TEAM_KILL_PANE_TREE;
    await withAcceptedProvider('pane-tree-wait-team', async (teamRoot) => {
      const workerDir = join(teamRoot, 'workers', 'worker-1');
      const requestFile = join(workerDir, 'shutdown-request.json');
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      // a timeout above zero makes the shutdown wait for the worker; the worker answers once its request to exit is on disk
      const shutdown = shutdownTeamV2('pane-tree-wait-team', cwd, { timeoutMs: 30_000 });
      await vi.waitFor(async () => expect(await exists(requestFile)).toBe(true), { timeout: 15_000, interval: 20 });
      await writeJson(cwd, join(workerDir, 'shutdown-ack.json'), { status: 'accept', reason: 'ok', updated_at: new Date().toISOString() });
      await expect(shutdown).resolves.toMatchObject({ outcome: 'cleaned' });
      expect(tmuxSessionMocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(paneState.events).toContain('kill-pane');
    });
  }, 60_000);

  it('carries a tree read during the wait whose write failed to the fence when the worker exits first, and signals it', async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const startedLater = { panePid: 4_000_000, pids: [4_000_001, 4_000_002], startIdentities: new Map([[4_000_001, 'start-4000001'], [4_000_002, 'start-4000002']]) };
    await withAcceptedProvider('pane-tree-carry-team', async (teamRoot, _provider, attempt) => {
      const workerDir = join(teamRoot, 'workers', 'worker-1');
      const captureFile = `${attempt.decisionPath}.retired.fenced-capture`;
      let reads = 0;
      tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
        reads += 1;
        if (reads === 1) return FIXTURE_TREE;
        if (reads === 2) { // the read of the wait: its write fails, the worker acknowledges and its pane is gone at the next reads
          await rm(captureFile, { force: true });
          await mkdir(join(captureFile, 'occupied'), { recursive: true });
          await writeJson(cwd, join(workerDir, 'shutdown-ack.json'), { status: 'accept', reason: 'ok', updated_at: new Date().toISOString() });
          return startedLater;
        }
        if (reads === 3) await rm(captureFile, { recursive: true, force: true }); // before the fence: the fence writes its own capture
        return null;
      });
      const { shutdownTeamV2 } = await import('../runtime-v2.js');
      const result = await shutdownTeamV2('pane-tree-carry-team', cwd, { timeoutMs: 30_000 });
      expect(result).not.toMatchObject({ outcome: 'preserved', reason: 'provider_cleanup_unverified' });
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(startedLater);
    });
  }, 60_000);
});
