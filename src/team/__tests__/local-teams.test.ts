import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';
import { listLocalTeams, readLocalTeams, registerLocalTeam, unregisterLocalTeam } from '../local-teams.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

// The team index: which teams this computer has started, read across projects.
// The start test at the end runs startTeamV2 with tmux and the provider launch mocked, as in runtime-v2.pr-flow.test.ts.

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

const INSTANCE_A = '11111111-1111-4111-8111-111111111111';
const INSTANCE_B = '22222222-2222-4222-8222-222222222222';
const INSTANCE_C = '33333333-3333-4333-8333-333333333333';

let home = '';
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeAt(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

// A revisioned config that readTeamConfig accepts; `instanceId` is written only when given.
function writeTeam(cwd: string, teamName: string, instanceId?: string): void {
  const config = {
    name: teamName,
    ...(instanceId ? { instance_id: instanceId } : {}),
    task: 'local team index test',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    created_at: new Date().toISOString(),
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
  };
  writeAt(absPath(cwd, TeamPaths.config(teamName)), JSON.stringify(config));
}

function register(cwd: string, teamName: string, instanceId: string): void {
  registerLocalTeam({
    schema_version: 1,
    instance_id: instanceId,
    team_name: teamName,
    cwd,
    team_state_root: teamStateRoot(cwd, teamName),
    created_at: new Date().toISOString(),
  });
}

// The index lives in the global state, so OMC_HOME points it at the test home.
function indexFile(instanceId: string): string {
  return join(home, 'state', 'teams', `${instanceId}.json`);
}

beforeEach(async () => {
  home = realpathSync.native(await mkdtemp(join(tmpdir(), 'local-teams-home-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OMC_HOME', home);
  vi.stubEnv('OMC_STATE_DIR', undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('local team index', () => {
  it('lists the teams of every project from the index', async () => {
    const projectA = tempDir('local-teams-a-');
    const projectB = tempDir('local-teams-b-');
    writeTeam(projectA, 'alpha', INSTANCE_A);
    register(projectA, 'alpha', INSTANCE_A);
    writeTeam(projectB, 'beta', INSTANCE_B);
    register(projectB, 'beta', INSTANCE_B);

    const teams = await listLocalTeams();

    expect(teams.map((team) => team.cwd).sort()).toEqual([projectA, projectB].sort());
    expect(teams.map((team) => team.instance_id).sort()).toEqual([INSTANCE_A, INSTANCE_B].sort());
  });

  it('hides a record whose instance id is not the one in the team config', async () => {
    const project = tempDir('local-teams-mismatch-');
    writeTeam(project, 'swapped', INSTANCE_B);
    register(project, 'swapped', INSTANCE_A);

    await expect(readLocalTeams()).resolves.toEqual({ teams: [], unreadable: [] });
  });

  it('removes the record of a team whose state is gone when another team is registered', async () => {
    const project = tempDir('local-teams-gone-');
    writeTeam(project, 'gone', INSTANCE_A);
    register(project, 'gone', INSTANCE_A);
    rmSync(teamStateRoot(project, 'gone'), { recursive: true, force: true });
    writeTeam(project, 'fresh', INSTANCE_B);

    register(project, 'fresh', INSTANCE_B);

    expect(existsSync(indexFile(INSTANCE_A))).toBe(false);
    expect(existsSync(indexFile(INSTANCE_B))).toBe(true);
  });

  it('removes the record of a team removed from a centralized store that is still mounted', async () => {
    const store = tempDir('local-teams-store-');
    const project = tempDir('local-teams-store-project-');
    vi.stubEnv('OMC_STATE_DIR', store);
    writeTeam(project, 'removed', INSTANCE_A);
    register(project, 'removed', INSTANCE_A);
    rmSync(teamStateRoot(project, 'removed'), { recursive: true, force: true });
    writeTeam(project, 'fresh', INSTANCE_B);

    register(project, 'fresh', INSTANCE_B);

    expect(existsSync(indexFile(INSTANCE_A))).toBe(false);
    expect(existsSync(indexFile(INSTANCE_B))).toBe(true);
  });

  it('keeps the record of a team whose centralized store is unmounted', async () => {
    const store = tempDir('local-teams-unmounted-');
    const project = tempDir('local-teams-unmounted-project-');
    vi.stubEnv('OMC_STATE_DIR', store);
    writeTeam(project, 'unplugged', INSTANCE_A);
    register(project, 'unplugged', INSTANCE_A);
    // An unmounted disk leaves its mount point empty: the team store is gone, the folder above it is not.
    rmSync(store, { recursive: true, force: true });
    mkdirSync(store);
    const other = tempDir('local-teams-unmounted-other-');

    register(other, 'fresh', INSTANCE_B);

    expect(existsSync(indexFile(INSTANCE_A))).toBe(true);
    expect(JSON.parse(readFileSync(indexFile(INSTANCE_A), 'utf-8'))).toMatchObject({ team_name: 'unplugged' });
  });

  it('keeps the record of a team whose project folder is unmounted', async () => {
    const project = tempDir('local-teams-unplugged-project-');
    writeTeam(project, 'unplugged', INSTANCE_A);
    register(project, 'unplugged', INSTANCE_A);
    rmSync(project, { recursive: true, force: true });
    const other = tempDir('local-teams-unplugged-other-');
    writeTeam(other, 'fresh', INSTANCE_B);

    register(other, 'fresh', INSTANCE_B);

    expect(existsSync(indexFile(INSTANCE_A))).toBe(true);
  });

  it('keeps the record of a team whose state root is relative, as under a relative OMC_STATE_DIR', async () => {
    // A relative root is read against the process folder, so its existence here says nothing about the team.
    const other = tempDir('local-teams-relative-');
    writeAt(indexFile(INSTANCE_A), JSON.stringify({
      schema_version: 1,
      instance_id: INSTANCE_A,
      team_name: 'relative',
      cwd: other,
      team_state_root: 'local-teams-relative-state/state/team/relative',
      created_at: new Date().toISOString(),
    }));

    register(other, 'fresh', INSTANCE_B);

    expect(existsSync(indexFile(INSTANCE_A))).toBe(true);
  });

  it('keeps the record and the listing of a live team when another team is registered', async () => {
    const live = tempDir('local-teams-live-');
    const other = tempDir('local-teams-other-');
    writeTeam(live, 'live', INSTANCE_A);
    register(live, 'live', INSTANCE_A);
    writeTeam(other, 'other', INSTANCE_B);

    register(other, 'other', INSTANCE_B);

    expect(existsSync(indexFile(INSTANCE_A))).toBe(true);
    expect((await listLocalTeams()).map((team) => team.team_name).sort()).toEqual(['live', 'other']);
  });

  it('names a changed project identity, not OMC_STATE_DIR, when OMC_STATE_DIR is unchanged', async () => {
    const store = tempDir('local-teams-identity-');
    const project = tempDir('local-teams-identity-project-');
    vi.stubEnv('OMC_STATE_DIR', store);
    // The record points at a state root under the same store that this project does not compute.
    const recorded = join(store, 'recorded-elsewhere', 'state', 'team', 'renamed');
    mkdirSync(recorded, { recursive: true });
    writeAt(indexFile(INSTANCE_A), JSON.stringify({
      schema_version: 1,
      instance_id: INSTANCE_A,
      team_name: 'renamed',
      cwd: project,
      team_state_root: recorded,
      created_at: new Date().toISOString(),
    }));

    const result = await readLocalTeams();

    expect(result.teams).toEqual([]);
    expect(result.unreadable).toHaveLength(1);
    expect(result.unreadable[0].reason).toContain('project identity');
    expect(result.unreadable[0].reason).not.toContain('OMC_STATE_DIR');
  });

  it('reports a damaged team state and still lists the readable team', async () => {
    const good = tempDir('local-teams-good-');
    const damaged = tempDir('local-teams-damaged-');
    writeTeam(good, 'good', INSTANCE_A);
    register(good, 'good', INSTANCE_A);
    writeTeam(damaged, 'bad', INSTANCE_B);
    writeFileSync(absPath(damaged, TeamPaths.config('bad')), '{');
    register(damaged, 'bad', INSTANCE_B);

    const result = await readLocalTeams();

    expect(result.teams.map((team) => team.team_name)).toEqual(['good']);
    expect(result.unreadable).toEqual([{ team_name: 'bad', cwd: damaged, reason: 'the team state is damaged' }]);
  });

  it('reports a team state written under another OMC_STATE_DIR and lists nothing', async () => {
    const stateA = tempDir('local-teams-state-a-');
    const stateB = tempDir('local-teams-state-b-');
    const project = tempDir('local-teams-roamer-');
    vi.stubEnv('OMC_STATE_DIR', stateA);
    writeTeam(project, 'roamer', INSTANCE_A);
    register(project, 'roamer', INSTANCE_A);
    vi.stubEnv('OMC_STATE_DIR', stateB);

    const result = await readLocalTeams();

    expect(result.teams).toEqual([]);
    expect(result.unreadable).toHaveLength(1);
    expect(result.unreadable[0].reason).toContain('OMC_STATE_DIR differs');
  });

  it('lists the teams of the given project that have no index record, with a null instance id', async () => {
    const project = tempDir('local-teams-legacy-');
    writeTeam(project, 'legacy-one');
    writeTeam(project, 'legacy-two');

    await expect(readLocalTeams()).resolves.toEqual({ teams: [], unreadable: [] });

    const teams = await listLocalTeams({ cwd: project });
    expect(teams.map((team) => team.team_name).sort()).toEqual(['legacy-one', 'legacy-two']);
    expect(teams.every((team) => team.instance_id === null && team.cwd === project)).toBe(true);
  });

  it('removes a closed team record and treats a missing record as no error', () => {
    const project = tempDir('local-teams-close-');
    writeTeam(project, 'closing', INSTANCE_A);
    register(project, 'closing', INSTANCE_A);

    unregisterLocalTeam(INSTANCE_A);
    expect(existsSync(indexFile(INSTANCE_A))).toBe(false);

    expect(() => unregisterLocalTeam(INSTANCE_C)).not.toThrow();
  });

  it('does not create the index when it reads', async () => {
    await readLocalTeams({ cwd: tempDir('local-teams-read-only-') });

    expect(existsSync(join(home, 'state', 'teams'))).toBe(false);
  });
});

// A git repository with one commit on `main`; the state directory is ignored so the leader stays clean.
function initLeaderRepo(dir: string): void {
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-q']);
  git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(['config', 'user.email', 'test@test.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, '.gitignore'), '.omc/\n');
  writeFileSync(join(dir, 'README.md'), '# Test\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial commit']);
}

describe('team start with the index location blocked', () => {
  let cwd = '';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mocks.createTeamSession.mockResolvedValue({
      sessionName: 'local-teams-start-session',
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
      if (args[0] === 'split-window') return { stdout: '%2\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    mocks.queueInboxInstruction.mockResolvedValue({ ok: true, reason: 'transport_direct', transport: 'transport_direct' });
    cwd = tempDir('local-teams-start-');
    initLeaderRepo(cwd);
  });

  afterEach(() => {
    if (cwd) removeWithPushGuards(cwd);
  });

  it('starts the team when the index location is a file, and reports the failed index write', async () => {
    mkdirSync(join(home, 'state'), { recursive: true });
    writeFileSync(join(home, 'state', 'teams'), 'not a directory');
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { readTeamConfig } = await import('../monitor.js');
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });

    try {
      await startTeamV2({
        teamName: 'index-blocked',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Task', description: 'Do it' }],
        cwd,
        pluginConfig: {},
      });
    } finally {
      spy.mockRestore();
    }

    await expect(readTeamConfig('index-blocked', cwd)).resolves.toMatchObject({ name: 'index-blocked' });
    expect(written.some((text) => text.includes('[team/runtime-v2] local team index not written:'))).toBe(true);
  });

  it('registers the team in the index when the start succeeds', async () => {
    const { startTeamV2 } = await import('../runtime-v2.js');
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });

    try {
      await startTeamV2({
        teamName: 'indexed',
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Task', description: 'Do it' }],
        cwd,
        pluginConfig: {},
      });
    } finally {
      spy.mockRestore();
    }

    const indexDir = join(home, 'state', 'teams');
    const files = readdirSync(indexDir);
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(indexDir, files[0]), 'utf-8'))).toMatchObject({ team_name: 'indexed' });
    expect(written.some((text) => text.includes('local team index not written'))).toBe(false);
  });
});
