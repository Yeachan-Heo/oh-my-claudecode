import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { realpathSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { tmpdir } from 'os';
import { TeamPaths, absPath } from '../state-paths.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';
import { LAUNCH_ENV_NAMES } from '../model-contract.js';

// The launch environment a worker record keeps (launch_env, launch_env_missing_names), read back at recovery and scale-up.
// Tmux, the provider launch and the binary resolver are mocked as in runtime-v2.pr-flow.test.ts; git and the team state files are real.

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

const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const TEAM = 'launch-env-recovery';
const TASKS = [{ subject: 'Task', description: 'Do it' }];
const SCALE_ENV = { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv;

// Each test starts without the variables of LAUNCH_ENV_NAMES (model-contract.ts), so only what it sets reaches the worker.

function readJson(text: string): { workers: Array<Record<string, unknown>> } {
  return JSON.parse(text) as { workers: Array<Record<string, unknown>> };
}

// The launch environment recorded on the first worker of a config or manifest text.
function launchEnvOf(text: string): Record<string, string> {
  return (readJson(text).workers[0]?.launch_env ?? {}) as Record<string, string>;
}

// The attempt id of a pane must be a UUID; deriving it from the pane keeps the workers of one team apart.
function attemptIdFor(paneId: string): string {
  return `11111111-1111-4111-8111-${paneId.slice(1).padStart(12, '0')}`;
}

describe('launch environment recorded on a worker, across recovery, start and scale-up', () => {
  let cwd = '';
  let home = '';

  beforeEach(async () => {
    vi.clearAllMocks();
    home = await mkdtemp(join(tmpdir(), 'launch-env-home-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_STATE_DIR', undefined);
    for (const name of LAUNCH_ENV_NAMES) vi.stubEnv(name, undefined);
    vi.resetModules();
    mocks.createTeamSession.mockResolvedValue({
      sessionName: 'launch-env-session',
      leaderPaneId: '%1',
      workerPaneIds: [],
      sessionMode: 'split-pane',
      tmuxServerIdentity: FIXTURE_TMUX_SERVER_IDENTITY,
    });
    // Each split gets a pane of its own, so a scaled-up worker does not share the pane of a started one.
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
    mocks.spawnWorkerInPane.mockResolvedValue(undefined);
    mocks.spawnOwnedWorkerInPane.mockImplementation(async (sessionName: string, ownership: { paneId: string }, config: { teamName: string; workerName: string; provider: string }) => {
      await mocks.spawnWorkerInPane(sessionName, ownership.paneId, config);
      return {
        ownership,
        provider: config.provider,
        attempt: {
          attempt_id: attemptIdFor(ownership.paneId),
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
    cwd = await mkdtemp(join(tmpdir(), 'launch-env-recovery-'));
    initLeaderRepo(cwd, 'main');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (cwd) removeWithPushGuards(cwd);
    if (home) await rm(home, { recursive: true, force: true });
  });

  // Recovers a dead worker whose record is `worker`, with a launch descriptor of `agentType`, and returns the environment of its pane.
  async function recoveredEnv(worker: Record<string, unknown>, agentType: 'claude' | 'codex' = 'claude'): Promise<NodeJS.ProcessEnv> {
    const { buildRecoveryPaneContext } = await import('../runtime-v2.js');
    const pending = await buildRecoveryPaneContext(
      { teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'request-1', instanceId: INSTANCE_ID } as never,
      { workerName: 'worker-1', recoveryId: 'recovery-1', replacementGeneration: 1 } as never,
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], working_dir: cwd, ...worker } as never,
      { schema_version: 1, provider: agentType, model: null, binary: `/usr/bin/${agentType}`, args: [] } as never,
      { provider: 'tmux', providerTarget: 'demo-session:0', paneId: '%2', splitTarget: '', leaderPaneId: '%1', reservedPaneIds: [], source: 'adopted' } as never,
      'attempt-1',
      INSTANCE_ID as never,
    );
    return pending.gate.env ?? {};
  }

  // The environment the pane spawn passed to the worker of this name; a missing spawn fails the test.
  function spawnedEnvOf(workerName: string): Record<string, string | undefined> {
    const call = mocks.spawnOwnedWorkerInPane.mock.calls.find(
      (args) => (args[2] as { workerName?: string } | undefined)?.workerName === workerName,
    );
    const config = call?.[2] as { envVars: Record<string, string | undefined> } | undefined;
    if (!config) throw new Error(`no pane spawn for ${workerName}`);
    return config.envVars;
  }

  // A recovered Claude worker recorded on Bedrock gets that route back when this process does not set it.
  it('restores a recorded CLAUDE_CODE_USE_BEDROCK when the recovering process lacks it', async () => {
    vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', undefined);
    const env = await recoveredEnv({ launch_env: { CLAUDE_CODE_USE_BEDROCK: '1' } });
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
  });

  // A recovered Claude worker keeps the chat settings recorded at start when this process sets no chat switch; recovery and wake take this environment.
  it('gives a recovered Claude worker the chat settings recorded at start, when this process sets no chat switch', async () => {
    const recorded = JSON.stringify({ OMC_TELEGRAM: '1', OMC_NOTIFY_PROFILE: 'work' });
    const env = await recoveredEnv({ launch_env: { OMC_WORKER_ALERT_LEAD: recorded } });
    expect(env.OMC_WORKER_ALERT_LEAD).toBe(recorded);
  });

  // A chat switch this process sets makes it compute the chat settings itself; the recorded settings do not replace them.
  it('computes the chat settings from this process when it sets a chat switch, instead of the recorded ones', async () => {
    vi.stubEnv('OMC_SLACK', '1');
    const env = await recoveredEnv({ launch_env: { OMC_WORKER_ALERT_LEAD: JSON.stringify({ OMC_TELEGRAM: '1' }) } });
    const lead = JSON.parse(env.OMC_WORKER_ALERT_LEAD ?? '') as Record<string, string>;
    expect(lead).toMatchObject({ OMC_SLACK: '1' });
    expect(lead).not.toHaveProperty('OMC_TELEGRAM');
  });

  // The model the recovering process sets wins over the one recorded at start.
  it('keeps the current ANTHROPIC_MODEL over the recorded one', async () => {
    vi.stubEnv('ANTHROPIC_MODEL', 'current-model');
    const env = await recoveredEnv({ launch_env: { ANTHROPIC_MODEL: 'recorded-model' } });
    expect(env.ANTHROPIC_MODEL).toBe('current-model');
  });

  // A work point opt-out recorded at start reaches the recovered worker, as it reached the started one.
  it('restores a recorded OMC_PRESERVE_DIRTY=0 and OMC_AUTO_CHECKPOINT=0 when the recovering process lacks them', async () => {
    const env = await recoveredEnv({ launch_env: { OMC_PRESERVE_DIRTY: '0', OMC_AUTO_CHECKPOINT: '0' } });
    expect(env.OMC_PRESERVE_DIRTY).toBe('0');
    expect(env.OMC_AUTO_CHECKPOINT).toBe('0');
  });

  // A passthrough value is a secret the lead forwards by name: it must not reach config.json or the manifest, only its name does.
  it('keeps a passthrough value out of config.json and the manifest, and records its name', async () => {
    vi.stubEnv('OMC_TEAM_WORKER_ENV_PASSTHROUGH', 'OMC_TEST_WORKER_SECRET');
    vi.stubEnv('OMC_TEST_WORKER_SECRET', 'worker-secret-value-0001');
    const { startTeamV2 } = await import('../runtime-v2.js');
    await startTeamV2({ teamName: `${TEAM}-pass`, workerCount: 1, agentTypes: ['claude'], tasks: TASKS, cwd, pluginConfig: {} });

    const configText = await readFile(absPath(cwd, TeamPaths.config(`${TEAM}-pass`)), 'utf8');
    const manifestText = await readFile(absPath(cwd, TeamPaths.manifest(`${TEAM}-pass`)), 'utf8');
    expect(configText).not.toContain('worker-secret-value-0001');
    expect(manifestText).not.toContain('worker-secret-value-0001');
    expect(readJson(configText).workers[0]?.launch_env_missing_names).toEqual(['OMC_TEST_WORKER_SECRET']);
    expect(readJson(manifestText).workers[0]?.launch_env_missing_names).toEqual(['OMC_TEST_WORKER_SECRET']);
  });

  // The failed-turn alert of a Claude worker gets the lead's chat switches from OMC_WORKER_ALERT_LEAD. The chat token is read by the worker's
  // launch, so it must not reach config.json or the manifest.
  it('records the chat switches of a Claude lead in config.json and the manifest, never the chat token', async () => {
    vi.stubEnv('OMC_TELEGRAM', '1');
    vi.stubEnv('OMC_TELEGRAM_BOT_TOKEN', 'chat-token-0001-secret');
    const { startTeamV2 } = await import('../runtime-v2.js');
    await startTeamV2({ teamName: `${TEAM}-chat`, workerCount: 1, agentTypes: ['claude'], tasks: TASKS, cwd, pluginConfig: {} });

    const configText = await readFile(absPath(cwd, TeamPaths.config(`${TEAM}-chat`)), 'utf8');
    const manifestText = await readFile(absPath(cwd, TeamPaths.manifest(`${TEAM}-chat`)), 'utf8');
    expect(configText).not.toContain('chat-token-0001-secret');
    expect(manifestText).not.toContain('chat-token-0001-secret');
    expect(JSON.parse(launchEnvOf(configText).OMC_WORKER_ALERT_LEAD ?? '')).toMatchObject({ OMC_TELEGRAM: '1' });
    expect(launchEnvOf(manifestText)).toEqual(launchEnvOf(configText));
  });

  // A Claude worker added by scale-up takes the chat settings of the environment scale-up is given; its chat token reaches neither its environment nor its record.
  it('gives a Claude worker added by scale-up the chat settings and never the chat token', async () => {
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { scaleUp } = await import('../scaling.js');
    await startTeamV2({ teamName: `${TEAM}-chat-scale`, workerCount: 1, agentTypes: ['claude'], tasks: TASKS, cwd, pluginConfig: {} });

    const scaleEnv = { ...SCALE_ENV, OMC_TELEGRAM: '1', OMC_TELEGRAM_BOT_TOKEN: 'chat-token-0002-secret' } as NodeJS.ProcessEnv;
    const result = await scaleUp(`${TEAM}-chat-scale`, 1, 'claude', TASKS, cwd, scaleEnv);
    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });

    const envVars = spawnedEnvOf('worker-2');
    expect(JSON.parse(envVars.OMC_WORKER_ALERT_LEAD ?? '')).toMatchObject({ OMC_TELEGRAM: '1' });
    expect(envVars).not.toHaveProperty('OMC_TELEGRAM_BOT_TOKEN');
    expect(Object.values(envVars)).not.toContain('chat-token-0002-secret');

    const configText = await readFile(absPath(cwd, TeamPaths.config(`${TEAM}-chat-scale`)), 'utf8');
    expect(configText).not.toContain('chat-token-0002-secret');
    const scaledWorker = readJson(configText).workers.find((worker) => worker.name === 'worker-2');
    expect(scaledWorker?.launch_env).toHaveProperty('OMC_WORKER_ALERT_LEAD');
  });

  // A Codex team with no settings records an empty launch_env, at start and for a worker added by scale-up.
  it('records an empty launch_env for a Codex worker without settings, at start and after scale-up', async () => {
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { scaleUp } = await import('../scaling.js');
    await startTeamV2({ teamName: `${TEAM}-codex`, workerCount: 1, agentTypes: ['codex'], tasks: TASKS, cwd, pluginConfig: {} });

    const configPath = absPath(cwd, TeamPaths.config(`${TEAM}-codex`));
    const manifestPath = absPath(cwd, TeamPaths.manifest(`${TEAM}-codex`));
    const startedWorker = readJson(await readFile(configPath, 'utf8')).workers[0];
    const startedManifestWorker = readJson(await readFile(manifestPath, 'utf8')).workers[0];
    expect(startedWorker?.launch_env).toEqual({});
    expect(startedWorker).not.toHaveProperty('launch_env_missing_names');
    expect(startedManifestWorker?.launch_env).toEqual({});
    expect(startedManifestWorker).not.toHaveProperty('launch_env_missing_names');

    const result = await scaleUp(`${TEAM}-codex`, 1, 'codex', TASKS, cwd, SCALE_ENV);
    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    const scaledWorker = readJson(await readFile(configPath, 'utf8')).workers.find((worker) => worker.name === 'worker-2');
    expect(scaledWorker?.launch_env).toEqual({});
    expect(scaledWorker).not.toHaveProperty('launch_env_missing_names');
  });

  // Start stores a team under its 30-character slug, so a scale-up given the same 33-character name must reach that team.
  it('scales up a team started under a name longer than 30 characters', async () => {
    const longTeam = `${TEAM}-long-scale-up`;
    expect(longTeam).toHaveLength(33);
    const { startTeamV2 } = await import('../runtime-v2.js');
    const { scaleUp } = await import('../scaling.js');
    await startTeamV2({ teamName: longTeam, workerCount: 1, agentTypes: ['codex'], tasks: TASKS, cwd, pluginConfig: {} });

    const result = await scaleUp(longTeam, 1, 'codex', TASKS, cwd, SCALE_ENV);
    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
  });

  // A record written before launch_env existed recovers with the environment of this process, as it did before the field.
  it('recovers a record written before launch_env existed with the environment of this process only', async () => {
    vi.stubEnv('ANTHROPIC_MODEL', 'current-model');
    const env = await recoveredEnv({});
    expect(env.ANTHROPIC_MODEL).toBe('current-model');
    expect(env).not.toHaveProperty('CLAUDE_CODE_USE_BEDROCK');
    expect(env.OMC_TEAM_WORKER).toBe(`${TEAM}/worker-1`);
  });

  // A project with a GitHub account gives its workers the session-bus and keyring variables at start, recovery and scale-up.
  // They hold addresses only, never the token: the fake gh below prints a token, so a token reaching a worker would show.
  describe.skipIf(process.platform === 'win32')('account passthrough to a worker, across start, recovery and scale-up', () => {
    const ACCOUNT_LOGIN = 'work';
    const RUNTIME_DIR = '/run/user/1000';
    let binDir = '';

    beforeEach(async () => {
      binDir = realpathSync.native(await mkdtemp(join(tmpdir(), 'launch-env-gh-')));
      await writeFile(join(binDir, 'gh'), '#!/bin/sh\necho tok-work\n');
      await chmod(join(binDir, 'gh'), 0o755);
      vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
      vi.stubEnv('XDG_RUNTIME_DIR', RUNTIME_DIR);
      vi.stubEnv('GH_TOKEN', undefined);
      vi.stubEnv('GITHUB_TOKEN', undefined);
      vi.stubEnv('OMC_TEAM_EXECUTION_BACKEND', undefined);
    });

    afterEach(async () => {
      if (binDir) await rm(binDir, { recursive: true, force: true });
    });

    function assignAccount(dir: string): void {
      execFileSync('git', ['config', '--local', 'omc.githubAccount', ACCOUNT_LOGIN], { cwd: dir, stdio: 'pipe' });
      execFileSync('git', ['config', '--local', 'omc.githubHost', 'github.com'], { cwd: dir, stdio: 'pipe' });
    }

    it('gives a started worker the session-bus and keyring variables, never the token', async () => {
      assignAccount(cwd);
      const { startTeamV2 } = await import('../runtime-v2.js');
      await startTeamV2({ teamName: `${TEAM}-acct-start`, workerCount: 1, agentTypes: ['codex'], tasks: TASKS, cwd, pluginConfig: {} });

      const envVars = spawnedEnvOf('worker-1');
      expect(envVars.XDG_RUNTIME_DIR).toBe(RUNTIME_DIR);
      expect(envVars).not.toHaveProperty('GH_TOKEN');
      expect(Object.values(envVars)).not.toContain('tok-work');
    });

    it('gives a recovered worker the session-bus and keyring variables, never the token', async () => {
      assignAccount(cwd);
      const env = await recoveredEnv({});
      expect(env.XDG_RUNTIME_DIR).toBe(RUNTIME_DIR);
      expect(env).not.toHaveProperty('GH_TOKEN');
      expect(Object.values(env)).not.toContain('tok-work');
    });

    it('gives a worker added by scale-up the same variables, from the environment scale-up is given', async () => {
      assignAccount(cwd);
      const { startTeamV2 } = await import('../runtime-v2.js');
      const { scaleUp } = await import('../scaling.js');
      await startTeamV2({ teamName: `${TEAM}-acct-scale`, workerCount: 1, agentTypes: ['codex'], tasks: TASKS, cwd, pluginConfig: {} });

      const scaleEnv = { ...SCALE_ENV, XDG_RUNTIME_DIR: RUNTIME_DIR } as NodeJS.ProcessEnv;
      const result = await scaleUp(`${TEAM}-acct-scale`, 1, 'codex', TASKS, cwd, scaleEnv);
      expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });

      const envVars = spawnedEnvOf('worker-2');
      expect(envVars.XDG_RUNTIME_DIR).toBe(RUNTIME_DIR);
      expect(envVars).not.toHaveProperty('GH_TOKEN');
      expect(Object.values(envVars)).not.toContain('tok-work');
    });

    it('adds none of these variables to a project without an account, at start, recovery and scale-up', async () => {
      const { startTeamV2 } = await import('../runtime-v2.js');
      const { scaleUp } = await import('../scaling.js');
      await startTeamV2({ teamName: `${TEAM}-no-account`, workerCount: 1, agentTypes: ['codex'], tasks: TASKS, cwd, pluginConfig: {} });

      const scaleEnv = { ...SCALE_ENV, XDG_RUNTIME_DIR: RUNTIME_DIR } as NodeJS.ProcessEnv;
      const result = await scaleUp(`${TEAM}-no-account`, 1, 'codex', TASKS, cwd, scaleEnv);
      expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });

      expect(spawnedEnvOf('worker-1')).not.toHaveProperty('XDG_RUNTIME_DIR');
      expect(spawnedEnvOf('worker-2')).not.toHaveProperty('XDG_RUNTIME_DIR');
      expect(await recoveredEnv({})).not.toHaveProperty('XDG_RUNTIME_DIR');
    });
  });
});
