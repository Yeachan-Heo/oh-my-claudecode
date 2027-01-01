import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { readFileSync, realpathSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { LAUNCH_ENV_NAMES } from '../model-contract.js';
import { remoteSpecPath } from '../remote-launch.js';
import { writeRemoteLink } from '../remote-link.js';
import { TeamPaths, absPath } from '../state-paths.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

// A remote worker of a team start: its panel is launched in a pane like a local worker's, and the leader prepares the host copy.
// Tmux, the dispatch and the host preparation are mocked; git, the team state and the remote link file are real. The link is
// written the way the bridge writes it: with the launch attempt of the panel, which the pane carries as OMC_WORKER_LAUNCH_ATTEMPT_ID.

const mocks = vi.hoisted(() => ({
  createTeamSession: vi.fn(),
  spawnOwnedWorkerInPane: vi.fn(),
  splitTeamWorkerPaneWithEvidence: vi.fn(),
  workerPaneBelongsToOwnedProviderTarget: vi.fn(async () => true),
  observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
  getOwnedWorkerLiveness: vi.fn(async () => 'dead' as const),
  adoptWorkerPaneOwnership: vi.fn(),
  applyMainVerticalLayout: vi.fn(),
  tmuxExecAsync: vi.fn(),
  queueInboxInstruction: vi.fn(),
  workerPaneBelongsToProviderTarget: vi.fn(async () => true),
  probeRemoteWorkers: vi.fn(),
  prepareRemoteWorker: vi.fn(),
  deliverStartupInbox: vi.fn(async () => ({ ok: true, reason: 'sent' })),
  retryStartupInboxSubmit: vi.fn(),
  finalizeRemoteWorker: vi.fn(async () => undefined),
}));

const launchMocks = vi.hoisted(() => ({
  withWorkerLaunchAttemptFence: vi.fn(async (_attempt: unknown, fn: () => Promise<unknown>) => ({ ok: true as const, value: await fn() })),
  retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (_attempt: unknown, _reason: string, cleanup: () => Promise<boolean>) => cleanup()),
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
  return {
    ...actual,
    withWorkerLaunchAttemptFence: launchMocks.withWorkerLaunchAttemptFence,
    retireAndCleanupCurrentWorkerLaunchAttempt: launchMocks.retireAndCleanupCurrentWorkerLaunchAttempt,
  };
});

vi.mock('../../cli/tmux-utils.js', () => ({
  tmuxExecAsync: mocks.tmuxExecAsync,
}));

vi.mock('../tmux-session.js', async importOriginal => ({
  ...await importOriginal<typeof import('../tmux-session.js')>(),
  createTeamSession: mocks.createTeamSession,
  spawnOwnedWorkerInPane: mocks.spawnOwnedWorkerInPane,
  splitTeamWorkerPaneWithEvidence: mocks.splitTeamWorkerPaneWithEvidence,
  workerPaneBelongsToOwnedProviderTarget: mocks.workerPaneBelongsToOwnedProviderTarget,
  observeTmuxServerIdentity: mocks.observeTmuxServerIdentity,
  getOwnedWorkerLiveness: mocks.getOwnedWorkerLiveness,
  adoptWorkerPaneOwnership: mocks.adoptWorkerPaneOwnership,
  paneHasActiveTask: vi.fn(() => false),
  paneLooksReady: vi.fn(() => true),
  applyMainVerticalLayout: mocks.applyMainVerticalLayout,
  workerPaneBelongsToProviderTarget: mocks.workerPaneBelongsToProviderTarget,
  deliverStartupInbox: mocks.deliverStartupInbox,
  retryStartupInboxSubmit: mocks.retryStartupInboxSubmit,
}));

vi.mock('../model-contract.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../model-contract.js')>(),
  resolveValidatedBinaryPath: (agentType?: string) => `/usr/bin/${agentType ?? 'claude'}`,
  buildWorkerArgv: (agentType?: string) => [`/usr/bin/${agentType ?? 'claude'}`],
  assertHeadlessSupported: () => {},
  isHeadlessSupportedOnPlatform: () => true,
}));

vi.mock('../mcp-comm.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../mcp-comm.js')>(),
  queueInboxInstruction: mocks.queueInboxInstruction,
}));

vi.mock('../remote-prepare.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../remote-prepare.js')>(),
  probeRemoteWorkers: mocks.probeRemoteWorkers,
  prepareRemoteWorker: mocks.prepareRemoteWorker,
}));

// The finish of the host copy is its own concern: these tests only check that a failed start asks for it.
vi.mock('../remote-launch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../remote-launch.js')>(),
  finalizeRemoteWorker: mocks.finalizeRemoteWorker,
}));

const TEAM = 'remote-team-start';
const WORKER = 'worker-1';
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const TASKS = [{ subject: 'Task', description: 'Do it' }];
const PROBE = { host_id: 'host-1', base: 'base-commit', warnings: [`${WORKER} @build: model gpt-test is not installed`] };

// What the panel's pane does when the leader starts it: the hook runs once the pane exists, with the attempt the pane carries.
let panelStarted: (attemptId: string) => Promise<void> = async () => undefined;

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

// The attempt id of a pane must be a UUID; deriving it from the pane keeps the workers of one team apart.
function attemptIdFor(paneId: string): string {
  return `11111111-1111-4111-8111-${paneId.slice(1).padStart(12, '0')}`;
}

function readJson(text: string): { workers: Array<Record<string, unknown>> } {
  return JSON.parse(text) as { workers: Array<Record<string, unknown>> };
}

// `started` is the host's report that the agent got past its startup screens; `lastError` is the reason the host gave when it ended.
async function publishLink(
  cwd: string,
  attemptId: string,
  state: 'connected' | 'reconnecting' | 'ended',
  options: { started?: boolean; lastError?: string } = {},
): Promise<void> {
  await mkdir(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), { recursive: true });
  await writeRemoteLink(TEAM, WORKER, cwd, {
    host: 'build',
    state,
    since: new Date().toISOString(),
    launch_attempt_id: attemptId,
    fetched_head: null,
    last_error: options.lastError ?? null,
    ...(options.started ? { started: true as const } : {}),
  });
}

// The host agent reports progress through the files it syncs; this one reports the start of the task under the attempt.
async function publishStatus(cwd: string, attemptId: string): Promise<void> {
  const dir = absPath(cwd, TeamPaths.workerDir(TEAM, WORKER));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'status.json'), JSON.stringify({
    state: 'working',
    current_task_id: '1',
    updated_at: new Date().toISOString(),
    launch_attempt_id: attemptId,
  }));
}

describe('team start with a remote worker', () => {
  let cwd = '';
  let home = '';
  let restoreConsole: (() => void) | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    panelStarted = async () => undefined;
    home = await mkdtemp(join(tmpdir(), 'remote-team-start-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_HOME', home);
    vi.stubEnv('OMC_STATE_DIR', undefined);
    for (const name of LAUNCH_ENV_NAMES) vi.stubEnv(name, undefined);
    writeFileSync(join(home, 'ssh-hosts.json'), JSON.stringify([{ name: 'build', host: 'build.example.com', root: '/srv/app' }]));
    vi.resetModules();
    mocks.createTeamSession.mockResolvedValue({
      sessionName: 'remote-team-session',
      leaderPaneId: '%1',
      workerPaneIds: [],
      sessionMode: 'split-pane',
      tmuxServerIdentity: FIXTURE_TMUX_SERVER_IDENTITY,
    });
    let paneSeq = 1;
    mocks.splitTeamWorkerPaneWithEvidence.mockImplementation(async (
      splitTarget: string,
      direction: 'right' | 'down',
      _cwd: string,
      provider: 'tmux' | 'cmux' = 'tmux',
      identity?: typeof FIXTURE_TMUX_SERVER_IDENTITY,
    ) => {
      paneSeq += 1;
      const paneId = `%${paneSeq}`;
      return {
        commandSucceeded: true as const,
        provider,
        splitTarget,
        direction,
        rawOutput: `${paneId}\n`,
        stderr: '',
        paneId,
        ...(provider === 'tmux' ? { tmuxServerIdentity: identity ?? FIXTURE_TMUX_SERVER_IDENTITY } : {}),
      };
    });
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
    mocks.spawnOwnedWorkerInPane.mockImplementation(async (
      _sessionName: string,
      ownership: { paneId: string },
      config: { workerName: string; provider: string },
    ) => {
      const attemptId = attemptIdFor(ownership.paneId);
      await panelStarted(attemptId);
      return {
        ownership,
        provider: config.provider,
        attempt: {
          attempt_id: attemptId,
          team_name: TEAM,
          worker_name: config.workerName,
          pane_id: ownership.paneId,
          provider: config.provider,
        },
      };
    });
    mocks.applyMainVerticalLayout.mockResolvedValue(undefined);
    mocks.tmuxExecAsync.mockImplementation(async (args: string[]) => {
      if (args[0] === 'split-window') return { stdout: '%2\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    // A local dispatch only records its outcome. Each test that starts a remote worker makes its dispatch run notify instead.
    mocks.queueInboxInstruction.mockReset();
    mocks.queueInboxInstruction.mockResolvedValue({ ok: true, reason: 'transport_direct', transport: 'transport_direct' });
    mocks.probeRemoteWorkers.mockResolvedValue(new Map([[WORKER, PROBE]]));
    mocks.prepareRemoteWorker.mockResolvedValue(HEAD);
    restoreConsole = undefined;
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'remote-team-start-')));
    initLeaderRepo(cwd, 'main');
  });

  afterEach(async () => {
    restoreConsole?.();
    vi.unstubAllEnvs();
    if (cwd) removeWithPushGuards(cwd);
    if (home) await rm(home, { recursive: true, force: true });
  });

  // The dispatch of a remote worker runs its notify, which is where the link is waited for and the startup evidence is read.
  function dispatchRunsNotify(): void {
    mocks.queueInboxInstruction.mockImplementation(async (params: {
      notify: (target: unknown, message: string) => Promise<unknown>;
      triggerMessage: string;
    }) => params.notify({}, params.triggerMessage));
  }

  it('starts a prompt-mode remote worker with the host state root in its remote.json, and records the remote worker', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    restoreConsole = () => errorLog.mockRestore();
    dispatchRunsNotify();
    panelStarted = async (attemptId) => {
      await publishLink(cwd, attemptId, 'connected', { started: true });
      await publishStatus(cwd, attemptId);
    };
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: TEAM,
      workerCount: 1,
      agentTypes: ['gemini'],
      workerHosts: [{ name: 'build' }],
      tasks: TASKS,
      cwd,
      pluginConfig: {},
    });

    expect(runtime.startupFailures ?? []).toEqual([]);
    expect(errorLog).toHaveBeenCalledWith(PROBE.warnings[0]);
    expect(mocks.probeRemoteWorkers).toHaveBeenCalledTimes(1);
    const prepareCall = mocks.prepareRemoteWorker.mock.calls[0] as [string, { name: string }, Record<string, unknown>, unknown];
    expect(prepareCall[1]).toMatchObject({ name: 'build' });
    expect(prepareCall[2]).toMatchObject({ repo: '/srv/app', team: TEAM, worker: WORKER, agent: 'gemini' });

    const spec = JSON.parse(readFileSync(remoteSpecPath(cwd, TEAM, WORKER), 'utf8')) as Record<string, unknown>;
    expect(spec).toMatchObject({
      host: 'build',
      host_id: PROBE.host_id,
      repo: '/srv/app',
      worker: WORKER,
      agent: 'gemini',
      base_commit: HEAD,
      initial_prompt: expect.stringContaining('$OMC_TEAM_STATE_ROOT/workers/worker-1/inbox.md'),
    });
    expect(spec).not.toHaveProperty('resume_session_id');
    expect(spec).not.toHaveProperty('expect_attempt_id');
    expect(String(spec.initial_prompt)).not.toContain(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)));

    // The panel runs the remote attach of this spec, not the agent.
    const panel = mocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as { launchBinary: string; launchArgs: string[] };
    expect(panel.launchBinary).toBe(process.execPath);
    expect(panel.launchArgs.slice(1)).toEqual(['team', 'remote-attach', '--spec', remoteSpecPath(cwd, TEAM, WORKER)]);

    const config = readJson(await readFile(absPath(cwd, TeamPaths.config(TEAM)), 'utf8'));
    const worker = config.workers[0];
    expect(worker).toMatchObject({
      name: WORKER,
      launch_attempt_id: attemptIdFor('%2'),
      remote: { host: 'build', workspace: '/srv/app' },
    });
    // The launch attempt the panel carries is the one the link file keeps.
    const link = JSON.parse(await readFile(absPath(cwd, `${TeamPaths.workerDir(TEAM, WORKER)}/remote-link.json`), 'utf8')) as {
      launch_attempt_id: string;
    };
    expect(link.launch_attempt_id).toBe(worker?.launch_attempt_id);
  });

  it('waits for a slow host start instead of reporting the startup evidence missing', async () => {
    dispatchRunsNotify();
    // The link comes up and the host reports the start 1.2 s after the panel starts. The start waits for both and succeeds.
    panelStarted = async (attemptId) => {
      setTimeout(() => {
        void publishLink(cwd, attemptId, 'connected', { started: true }).then(() => publishStatus(cwd, attemptId));
      }, 1_200);
    };
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: TEAM,
      workerCount: 1,
      agentTypes: ['gemini'],
      workerHosts: [{ name: 'build' }],
      tasks: TASKS,
      cwd,
      pluginConfig: {},
    });

    expect(runtime.startupFailures ?? []).toEqual([]);
    const config = readJson(await readFile(absPath(cwd, TeamPaths.config(TEAM)), 'utf8'));
    expect(config.workers[0]).toMatchObject({ remote: { host: 'build' } });
  });

  it('keeps a team without remote workers as it was: an empty probe list, no host copy, and a local panel', async () => {
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: TEAM,
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: TASKS,
      cwd,
      pluginConfig: {},
    });

    expect(runtime.startupFailures ?? []).toEqual([]);
    expect(mocks.probeRemoteWorkers).toHaveBeenCalledWith(cwd, []);
    expect(mocks.prepareRemoteWorker).not.toHaveBeenCalled();
    const launch = mocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as { launchArgs: string[] };
    expect(launch.launchArgs).not.toContain('remote-attach');
    const config = readJson(await readFile(absPath(cwd, TeamPaths.config(TEAM)), 'utf8'));
    expect(config.workers[0]).not.toHaveProperty('remote');
  });

  it.each(['claude', 'codex'] as const)('starts a %s remote worker with no keys typed into its panel, and succeeds once the host reports it started', async (agentType) => {
    dispatchRunsNotify();
    panelStarted = async (attemptId) => {
      await publishLink(cwd, attemptId, 'connected', { started: true });
      await publishStatus(cwd, attemptId);
    };
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: TEAM,
      workerCount: 1,
      agentTypes: [agentType],
      workerHosts: [{ name: 'build' }],
      tasks: TASKS,
      cwd,
      pluginConfig: {},
    });

    expect(runtime.startupFailures ?? []).toEqual([]);
    expect(mocks.deliverStartupInbox).not.toHaveBeenCalled();
    expect(mocks.retryStartupInboxSubmit).not.toHaveBeenCalled();
  });

  it('writes the inbox before the panel starts, and the dispatch rewrites the same bytes', async () => {
    const inboxPath = absPath(cwd, TeamPaths.inbox(TEAM, WORKER));
    let inboxBeforePanel = '';
    mocks.queueInboxInstruction.mockImplementation(async (params: {
      teamName: string;
      workerName: string;
      cwd: string;
      inbox: string;
      triggerMessage: string;
      deps: { writeWorkerInbox: (teamName: string, workerName: string, content: string, cwd: string) => Promise<void> };
      notify: (target: unknown, message: string) => Promise<unknown>;
    }) => {
      await params.deps.writeWorkerInbox(params.teamName, params.workerName, params.inbox, params.cwd);
      return params.notify({}, params.triggerMessage);
    });
    panelStarted = async (attemptId) => {
      inboxBeforePanel = await readFile(inboxPath, 'utf8');
      await publishLink(cwd, attemptId, 'connected', { started: true });
      await publishStatus(cwd, attemptId);
    };
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: TEAM,
      workerCount: 1,
      agentTypes: ['codex'],
      workerHosts: [{ name: 'build' }],
      tasks: TASKS,
      cwd,
      pluginConfig: {},
    });

    expect(runtime.startupFailures ?? []).toEqual([]);
    expect(inboxBeforePanel).not.toBe('');
    expect(await readFile(inboxPath, 'utf8')).toBe(inboxBeforePanel);
  });

  it('reports the reason the host gave when its agent ended before it started, and asks the host copy to finish', async () => {
    panelStarted = async (attemptId) => {
      await publishLink(cwd, attemptId, 'ended', { lastError: 'claude_directory_consent_required' });
    };
    const { startTeamV2 } = await import('../runtime-v2.js');

    const runtime = await startTeamV2({
      teamName: TEAM,
      workerCount: 1,
      agentTypes: ['claude'],
      workerHosts: [{ name: 'build' }],
      tasks: TASKS,
      cwd,
      pluginConfig: {},
    });

    expect(runtime.startupFailures).toEqual([
      expect.objectContaining({ worker: WORKER, reason: 'worker_startup_not_ready:claude_directory_consent_required' }),
    ]);
    expect(mocks.finalizeRemoteWorker).toHaveBeenCalledTimes(1);
  });
});

describe('waitForRemoteStart', () => {
  let cwd = '';

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'remote-start-wait-')));
    initLeaderRepo(cwd, 'main');
  });

  afterEach(async () => {
    if (cwd) removeWithPushGuards(cwd);
  });

  // The limits are passed in: a real start waits for minutes, these tests never do.
  const quick = { linkMs: 1_000, startMs: 1_000 };

  it('resolves started when the host reports the agent started for this attempt', async () => {
    await publishLink(cwd, 'attempt-a', 'connected', { started: true });
    const { waitForRemoteStart } = await import('../runtime-v2.js');

    await expect(waitForRemoteStart(TEAM, WORKER, cwd, 'attempt-a', quick)).resolves.toEqual({ outcome: 'started' });
  });

  it('does not take a connected link alone for a started agent', async () => {
    await publishLink(cwd, 'attempt-a', 'connected');
    const { waitForRemoteStart } = await import('../runtime-v2.js');

    // The link is up, but the host does not report the start within its own limit.
    await expect(waitForRemoteStart(TEAM, WORKER, cwd, 'attempt-a', { linkMs: 1_000, startMs: 0 })).resolves.toEqual({ outcome: 'timeout' });
  });

  it('waits for the link within linkMs, and then for the start within startMs', async () => {
    const { waitForRemoteStart } = await import('../runtime-v2.js');
    setTimeout(() => void publishLink(cwd, 'attempt-a', 'connected'), 100);
    setTimeout(() => void publishLink(cwd, 'attempt-a', 'connected', { started: true }), 300);

    await expect(waitForRemoteStart(TEAM, WORKER, cwd, 'attempt-a', { linkMs: 1_000, startMs: 1_000 })).resolves.toEqual({ outcome: 'started' });
  });

  it('does not take a link of another attempt for this start, and gives up at its limit', async () => {
    await publishLink(cwd, 'attempt-old', 'connected', { started: true });
    const { waitForRemoteStart } = await import('../runtime-v2.js');

    // A zero limit gives up on the first look.
    await expect(waitForRemoteStart(TEAM, WORKER, cwd, 'attempt-new', { linkMs: 0, startMs: 0 })).resolves.toEqual({ outcome: 'timeout' });
  });

  it('resolves ended with the host reason when the panel ended this attempt', async () => {
    await publishLink(cwd, 'attempt-a', 'ended', { lastError: 'claude_directory_consent_required' });
    const { waitForRemoteStart } = await import('../runtime-v2.js');

    await expect(waitForRemoteStart(TEAM, WORKER, cwd, 'attempt-a', quick)).resolves.toEqual({
      outcome: 'ended',
      reason: 'claude_directory_consent_required',
    });
  });

  it('resolves ended without a reason when the host gave none', async () => {
    await publishLink(cwd, 'attempt-a', 'ended');
    const { waitForRemoteStart } = await import('../runtime-v2.js');

    await expect(waitForRemoteStart(TEAM, WORKER, cwd, 'attempt-a', quick)).resolves.toEqual({ outcome: 'ended', reason: null });
  });

  it('keeps a started agent started while its link reconnects', async () => {
    await publishLink(cwd, 'attempt-a', 'reconnecting', { started: true });
    const { waitForRemoteStart } = await import('../runtime-v2.js');

    await expect(waitForRemoteStart(TEAM, WORKER, cwd, 'attempt-a', quick)).resolves.toEqual({ outcome: 'started' });
  });

  it('keeps waiting while the link reconnects, and gives up at its limit', async () => {
    await publishLink(cwd, 'attempt-a', 'reconnecting');
    const { waitForRemoteStart } = await import('../runtime-v2.js');

    await expect(waitForRemoteStart(TEAM, WORKER, cwd, 'attempt-a', { linkMs: 0, startMs: 0 })).resolves.toEqual({ outcome: 'timeout' });
  });
});

describe('startup reasons of a remote start', () => {
  let cwd = '';

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'remote-start-reason-')));
    initLeaderRepo(cwd, 'main');
  });

  afterEach(async () => {
    if (cwd) removeWithPushGuards(cwd);
  });

  it('names the host reason of an ended start, the generic one without it, and an ack timeout for a timeout', async () => {
    const { remoteStartFailureReason } = await import('../runtime-v2.js');

    expect(remoteStartFailureReason({ outcome: 'ended', reason: 'claude_directory_consent_required' }))
      .toBe('worker_startup_not_ready:claude_directory_consent_required');
    expect(remoteStartFailureReason({ outcome: 'ended', reason: null })).toBe('worker_startup_not_ready:remote_agent_ended');
    expect(remoteStartFailureReason({ outcome: 'timeout' })).toBe('startup_ack_timeout');
  });

  // The evidence window of a real start is tens of seconds, so these cases check the reason it falls back to, not the window itself.
  it('takes the host reason from the link when the startup evidence did not arrive', async () => {
    await publishLink(cwd, 'attempt-a', 'ended', { lastError: 'claude_directory_consent_required' });
    const { remoteEvidenceFailureReason } = await import('../runtime-v2.js');
    const fallback = vi.fn(async () => 'worker_startup_evidence_missing');

    await expect(remoteEvidenceFailureReason(TEAM, WORKER, cwd, 'attempt-a', fallback))
      .resolves.toBe('worker_startup_not_ready:claude_directory_consent_required');
    expect(fallback).not.toHaveBeenCalled();
  });

  it('reports an ack timeout when the link is reconnecting at the evidence check', async () => {
    await publishLink(cwd, 'attempt-a', 'reconnecting', { started: true });
    const { remoteEvidenceFailureReason } = await import('../runtime-v2.js');
    const fallback = vi.fn(async () => 'worker_startup_evidence_missing');

    await expect(remoteEvidenceFailureReason(TEAM, WORKER, cwd, 'attempt-a', fallback)).resolves.toBe('startup_ack_timeout');
    expect(fallback).not.toHaveBeenCalled();
  });

  it('keeps the evidence reason for a started agent whose link gave no reason', async () => {
    await publishLink(cwd, 'attempt-a', 'connected', { started: true });
    const { remoteEvidenceFailureReason } = await import('../runtime-v2.js');
    const fallback = vi.fn(async () => 'worker_startup_evidence_missing');

    await expect(remoteEvidenceFailureReason(TEAM, WORKER, cwd, 'attempt-a', fallback)).resolves.toBe('worker_startup_evidence_missing');
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('ignores a link of another attempt at the evidence check', async () => {
    await publishLink(cwd, 'attempt-old', 'ended', { lastError: 'claude_directory_consent_required' });
    const { remoteEvidenceFailureReason } = await import('../runtime-v2.js');
    const fallback = vi.fn(async () => 'worker_startup_evidence_missing');

    await expect(remoteEvidenceFailureReason(TEAM, WORKER, cwd, 'attempt-new', fallback)).resolves.toBe('worker_startup_evidence_missing');
  });
});
