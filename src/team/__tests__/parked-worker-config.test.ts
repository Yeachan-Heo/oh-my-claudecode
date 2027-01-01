import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTeamConfig, realignManifestHost, saveTeamConfigAtRevision, validateRevisionedTeamConfig } from '../monitor.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { observeTmuxServerIdentity } from '../tmux-session.js';
import type { TeamConfig, WorkerInfo } from '../types.js';

vi.mock('../tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux-session.js')>()),
  observeTmuxServerIdentity: vi.fn(),
}));

const teamName = 'parked-worker-team';
const serverA = { socket_path: '/tmp/omc-parked-worker-a.sock', server_pid: 12345, process_started_at: 'server-start-a' };
const serverB = { socket_path: '/tmp/omc-parked-worker-b.sock', server_pid: 23456, process_started_at: 'server-start-b' };
const parkedAt = '2026-12-31T06:00:00.000Z';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;

const configPath = (): string => absPath(cwd, TeamPaths.config(teamName));
const manifestPath = (): string => absPath(cwd, TeamPaths.manifest(teamName));

function baseConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: teamName,
    task: 'parked worker config test',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-12-31T00:00:00.000Z',
    tmux_session: 'parked-worker-team:0',
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    ...overrides,
  };
}

function workerWith(fields: Partial<WorkerInfo>): WorkerInfo {
  return { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], ...fields };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function readConfigFile(): TeamConfig {
  return JSON.parse(readFileSync(configPath(), 'utf8')) as TeamConfig;
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'parked-worker-config-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  vi.mocked(observeTmuxServerIdentity).mockReset();
  vi.mocked(observeTmuxServerIdentity).mockResolvedValue('matching');
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  rmSync(cwd, { recursive: true, force: true });
});

describe('host rebind of the tmux server', () => {
  it('accepts a rebind to a new server when no worker holds a pane_id', async () => {
    writeJson(configPath(), baseConfig({ tmux_server_identity: serverA }));
    writeJson(manifestPath(), { schema_version: 2, name: teamName, tmux_server_identity: serverA });

    await expect(saveTeamConfigAtRevision(baseConfig({ tmux_server_identity: serverB, state_revision: 2 }), 1, cwd, undefined, {
      hostRebind: { from: serverA },
    })).resolves.toBe(true);
    expect(readConfigFile()).toMatchObject({ state_revision: 2, tmux_server_identity: serverB });
    expect(JSON.parse(readFileSync(manifestPath(), 'utf8')).tmux_server_identity).toEqual(serverB);
  });

  it('refuses a rebind while a worker still holds a pane_id', async () => {
    writeJson(configPath(), baseConfig({ tmux_server_identity: serverA }));
    const proposed = baseConfig({ tmux_server_identity: serverB, state_revision: 2, workers: [workerWith({ pane_id: '%1' })] });

    await expect(saveTeamConfigAtRevision(proposed, 1, cwd, undefined, { hostRebind: { from: serverA } }))
      .rejects.toThrow('tmux_server_identity_immutable');
    expect(readConfigFile()).toMatchObject({ state_revision: 1, tmux_server_identity: serverA });
  });

  it('refuses a server change without the rebind option', async () => {
    writeJson(configPath(), baseConfig({ tmux_server_identity: serverA }));

    await expect(saveTeamConfigAtRevision(baseConfig({ tmux_server_identity: serverB, state_revision: 2 }), 1, cwd))
      .rejects.toThrow('tmux_server_identity_immutable');
    expect(readConfigFile()).toMatchObject({ tmux_server_identity: serverA });
  });

  it('refuses a rebind from a server other than the one on disk', async () => {
    writeJson(configPath(), baseConfig({ tmux_server_identity: serverA }));

    await expect(saveTeamConfigAtRevision(baseConfig({ tmux_server_identity: serverB, state_revision: 2 }), 1, cwd, undefined, {
      hostRebind: { from: serverB },
    })).rejects.toThrow('tmux_server_identity_immutable');
    expect(readConfigFile()).toMatchObject({ tmux_server_identity: serverA });
  });
});

describe('leader takeover', () => {
  it('accepts a takeover from the leader session that was read', async () => {
    writeJson(configPath(), baseConfig({ leader_session_id: 'session-old' }));

    await expect(saveTeamConfigAtRevision(baseConfig({ leader_session_id: 'session-new', state_revision: 2 }), 1, cwd, undefined, {
      leaderTakeover: { from: 'session-old' },
    })).resolves.toBe(true);
    expect(readConfigFile()).toMatchObject({ state_revision: 2, leader_session_id: 'session-new' });
  });

  it('refuses a takeover whose from does not match the recorded leader', async () => {
    writeJson(configPath(), baseConfig({ leader_session_id: 'session-old' }));

    await expect(saveTeamConfigAtRevision(baseConfig({ leader_session_id: 'session-new', state_revision: 2 }), 1, cwd, undefined, {
      leaderTakeover: { from: 'session-other' },
    })).rejects.toThrow('leader_session_id_immutable');
    expect(readConfigFile()).toMatchObject({ state_revision: 1, leader_session_id: 'session-old' });
  });

  it('accepts a takeover from undefined when no leader was recorded', async () => {
    writeJson(configPath(), baseConfig());

    await expect(saveTeamConfigAtRevision(baseConfig({ leader_session_id: 'session-new', state_revision: 2 }), 1, cwd, undefined, {
      leaderTakeover: { from: undefined },
    })).resolves.toBe(true);
    expect(readConfigFile()).toMatchObject({ leader_session_id: 'session-new' });
  });

  it('refuses a takeover from undefined when a leader is recorded', async () => {
    writeJson(configPath(), baseConfig({ leader_session_id: 'session-old' }));

    await expect(saveTeamConfigAtRevision(baseConfig({ leader_session_id: 'session-new', state_revision: 2 }), 1, cwd, undefined, {
      leaderTakeover: { from: undefined },
    })).rejects.toThrow('leader_session_id_immutable');
    expect(readConfigFile()).toMatchObject({ leader_session_id: 'session-old' });
  });
});

describe('manifest realignment after an interrupted host rebind', () => {
  const configWorkers = [workerWith({ name: 'config-worker', index: 2 })];

  // The config still names the old server while the manifest already names the new one: the state an interrupted rebind leaves.
  // The two files also disagree on session, leader pane and workers; the realignment must copy them from the config.
  function interruptedRebind(): void {
    writeJson(configPath(), baseConfig({
      tmux_server_identity: serverA,
      tmux_session: 'config-session:0',
      leader_pane_id: '%1',
      workers: configWorkers,
    }));
    writeJson(manifestPath(), {
      schema_version: 2,
      name: teamName,
      tmux_server_identity: serverB,
      tmux_session: 'manifest-session:0',
      leader_pane_id: '%9',
      workers: [workerWith({ name: 'manifest-worker' })],
    });
  }

  it('makes the read throw, then realigns the manifest to the config when the old server is dead', async () => {
    interruptedRebind();
    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('tmux_server_identity_mismatch');

    vi.mocked(observeTmuxServerIdentity).mockResolvedValueOnce('dead');
    await realignManifestHost(teamName, cwd);

    expect(observeTmuxServerIdentity).toHaveBeenCalledWith(serverA);
    expect(JSON.parse(readFileSync(manifestPath(), 'utf8'))).toMatchObject({
      tmux_server_identity: serverA,
      tmux_session: 'config-session:0',
      leader_pane_id: '%1',
      workers: configWorkers,
    });
    await expect(readTeamConfig(teamName, cwd)).resolves.toMatchObject({ tmux_server_identity: serverA });
  });

  it('changes nothing while the old server is alive', async () => {
    interruptedRebind();

    await realignManifestHost(teamName, cwd);
    expect(JSON.parse(readFileSync(manifestPath(), 'utf8')).tmux_server_identity).toEqual(serverB);
    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('tmux_server_identity_mismatch');
  });

  it('changes nothing while the old server state is unknown', async () => {
    interruptedRebind();
    vi.mocked(observeTmuxServerIdentity).mockResolvedValueOnce('unknown');

    await realignManifestHost(teamName, cwd);

    expect(observeTmuxServerIdentity).toHaveBeenCalledWith(serverA);
    expect(JSON.parse(readFileSync(manifestPath(), 'utf8'))).toMatchObject({
      tmux_server_identity: serverB,
      tmux_session: 'manifest-session:0',
      leader_pane_id: '%9',
    });
    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('tmux_server_identity_mismatch');
  });
});

describe('new configuration fields', () => {
  const stamp = '2026-12-31T05:00:00.000Z';
  const isValid = (overrides: Partial<TeamConfig>): boolean => validateRevisionedTeamConfig(baseConfig(overrides), teamName) !== null;
  const leaders = (count: number): Array<Record<string, unknown>> =>
    Array.from({ length: count }, (_, index) => ({ session_id: `session-${index}`, replaced_at: stamp }));
  const sleepState = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    phase: 'asleep', reason: 'user', owner: { pid: 4242, process_started_at: 'start-a' }, requested_at: stamp, updated_at: stamp, ...overrides,
  });

  it('accepts a configuration with none of the new fields unchanged', () => {
    const config = baseConfig({ tmux_server_identity: serverA });
    expect(validateRevisionedTeamConfig(config, teamName)).toBe(config);
  });

  it.each<[string, unknown, boolean]>([
    ['full record', { pid: 4242, start_identity: 'start-a', boot_id: 'boot-a', pid_namespace: 'ns-1' }, true],
    ['null boot and namespace', { pid: 4242, start_identity: 'start-a', boot_id: null, pid_namespace: null }, true],
    ['zero pid', { pid: 0, start_identity: 'start-a', boot_id: null, pid_namespace: null }, false],
    ['empty start identity', { pid: 4242, start_identity: '', boot_id: null, pid_namespace: null }, false],
    ['missing boot_id', { pid: 4242, start_identity: 'start-a', pid_namespace: null }, false],
    ['numeric boot_id', { pid: 4242, start_identity: 'start-a', boot_id: 7, pid_namespace: null }, false],
  ])('leader_process, %s', (_label, value, ok) => {
    expect(isValid({ leader_process: value as TeamConfig['leader_process'] })).toBe(ok);
  });

  it.each<[string, unknown, boolean]>([
    ['no entries', [], true],
    ['one hundred entries', leaders(100), true],
    ['one hundred and one entries', leaders(101), false],
    ['empty session id', [{ session_id: '', replaced_at: stamp }], false],
    ['session id with a space', [{ session_id: 'bad id', replaced_at: stamp }], false],
    ['replaced_at that is not a date', [{ session_id: 'session-0', replaced_at: 'yesterday' }], false],
    ['an object instead of an array', { session_id: 'session-0', replaced_at: stamp }, false],
  ])('former_leaders, %s', (_label, value, ok) => {
    expect(isValid({ former_leaders: value as TeamConfig['former_leaders'] })).toBe(ok);
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ['asleep by the user', sleepState(), true],
    ['waking after a restart', sleepState({ phase: 'waking', reason: 'restart' }), true],
    ['unknown phase', sleepState({ phase: 'running' }), false],
    ['unknown reason', sleepState({ reason: 'nap' }), false],
    ['zero owner pid', sleepState({ owner: { pid: 0, process_started_at: 'start-a' } }), false],
    ['empty owner start', sleepState({ owner: { pid: 4242, process_started_at: '' } }), false],
    ['missing owner', sleepState({ owner: undefined }), false],
    ['unparsable requested_at', sleepState({ requested_at: 'soon' }), false],
  ])('sleep, %s', (_label, value, ok) => {
    expect(isValid({ sleep: value as unknown as TeamConfig['sleep'] })).toBe(ok);
  });
});

describe('parked worker record', () => {
  const parkedFields = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    pane_id: '%5', reason: 'sleep', interrupted: false, parked_at: parkedAt, conversation: null, ...overrides,
  });
  const configWithWorker = (worker: WorkerInfo): TeamConfig => baseConfig({ workers: [worker] });

  it.each<[string, Record<string, unknown>, Partial<WorkerInfo>, boolean]>([
    ['stopped worker', parkedFields(), {}, true],
    ['returning worker with its own pane', parkedFields(), { pane_id: '%1' }, true],
    ['conversation recorded', parkedFields({ conversation: { provider: 'claude', session_id: 's-1', transcript_path: null } }), {}, true],
    ['cleanup pending', parkedFields({ cleanup_pending: true }), {}, true],
    ['unknown reason', parkedFields({ reason: 'crash' }), {}, false],
    ['interrupted not a boolean', parkedFields({ interrupted: 'no' }), {}, false],
    ['unparsable parked_at', parkedFields({ parked_at: 'never' }), {}, false],
    ['empty parked pane', parkedFields({ pane_id: '' }), {}, false],
    ['missing conversation', parkedFields({ conversation: undefined }), {}, false],
    ['conversation with empty session', parkedFields({ conversation: { provider: 'claude', session_id: '', transcript_path: null } }), {}, false],
    ['cleanup_pending false', parkedFields({ cleanup_pending: false }), {}, false],
  ])('parked, %s', (_label, parked, extra, ok) => {
    const worker = workerWith({ ...extra, parked: parked as unknown as WorkerInfo['parked'] });
    expect(validateRevisionedTeamConfig(configWithWorker(worker), teamName) !== null).toBe(ok);
  });

  it('reads a config with the new fields back unchanged', async () => {
    const config = baseConfig({
      tmux_server_identity: serverA,
      leader_session_id: 'session-new',
      leader_process: { pid: 4242, start_identity: 'start-a', boot_id: null, pid_namespace: null },
      former_leaders: [{ session_id: 'session-old', replaced_at: parkedAt }],
      sleep: { phase: 'asleep', reason: 'user', owner: { pid: 4242, process_started_at: 'start-a' }, requested_at: parkedAt, updated_at: parkedAt },
      workers: [workerWith({ parked: parkedFields({ conversation: { provider: 'claude', session_id: 's-1', transcript_path: null } }) as unknown as WorkerInfo['parked'] })],
    });
    writeJson(configPath(), config);

    await expect(readTeamConfig(teamName, cwd)).resolves.toEqual(config);
  });

  it('rejects a persisted config with a malformed new field as invalid_persisted_state', async () => {
    writeJson(configPath(), baseConfig({
      sleep: { phase: 'running', reason: 'user', owner: { pid: 4242, process_started_at: 'start-a' }, requested_at: parkedAt, updated_at: parkedAt } as unknown as TeamConfig['sleep'],
    }));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it('reads a config without the new fields exactly as it was written', async () => {
    const config = baseConfig({ tmux_server_identity: serverA });
    writeJson(configPath(), config);

    await expect(readTeamConfig(teamName, cwd)).resolves.toEqual(config);
  });
});
