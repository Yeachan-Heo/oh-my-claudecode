import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTeamConfig, saveTeamConfigAtRevision, validateRevisionedTeamConfig } from '../monitor.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { observeTmuxServerIdentity } from '../tmux-session.js';
import type { TeamConfig, WorkerInfo } from '../types.js';
import { canonicalizeWorkers } from '../worker-canonicalization.js';

vi.mock('../tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux-session.js')>()),
  observeTmuxServerIdentity: vi.fn(),
}));

const teamName = 'remote-worker-team';
const workerId = 'remote-worker-team-worker-1-0123456789abcdef';
const remote = { host: 'build', workspace: '/srv/app', worker_id: workerId };

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;

const configPath = (): string => absPath(cwd, TeamPaths.config(teamName));

function baseConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: teamName,
    task: 'remote worker config test',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-12-31T00:00:00.000Z',
    tmux_session: 'remote-worker-team:0',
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
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'remote-worker-config-')));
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

const malformedRemotes: Array<[string, unknown]> = [
  ['null', null],
  ['a string', 'build:/srv/app'],
  ['an array', [remote]],
  ['an empty host', { ...remote, host: '' }],
  ['a blank host', { ...remote, host: '   ' }],
  ['a host that is not a string', { ...remote, host: 7 }],
  ['no workspace', { host: 'build', worker_id: workerId }],
  ['a blank workspace', { ...remote, workspace: ' ' }],
  ['no worker id', { host: 'build', workspace: '/srv/app' }],
  ['a worker id one hex digit short', { ...remote, worker_id: 'remote-worker-team-worker-1-0123456789abcde' }],
  ['a worker id in upper-case hex', { ...remote, worker_id: 'remote-worker-team-worker-1-0123456789ABCDEF' }],
  ['a worker id without the hex suffix', { ...remote, worker_id: 'worker-1' }],
];

describe('remote field of a worker config', () => {
  it('accepts a local worker without a remote field', () => {
    expect(validateRevisionedTeamConfig(baseConfig({ workers: [workerWith({})] }), teamName)).not.toBeNull();
  });

  it('accepts a worker whose remote has host, workspace and a remote worker id', () => {
    expect(validateRevisionedTeamConfig(baseConfig({ workers: [workerWith({ remote })] }), teamName)).not.toBeNull();
  });

  it.each(malformedRemotes)('rejects a worker whose remote is %s', (_label, value) => {
    const worker = workerWith({ remote: value as WorkerInfo['remote'] });
    expect(validateRevisionedTeamConfig(baseConfig({ workers: [worker] }), teamName)).toBeNull();
  });

  it('reads a config with a remote worker back unchanged', async () => {
    const config = baseConfig({ workers: [workerWith({ remote })] });
    writeJson(configPath(), config);

    await expect(readTeamConfig(teamName, cwd)).resolves.toEqual(config);
  });

  it('saves a remote worker and keeps its remote field on disk and on read', async () => {
    writeJson(configPath(), baseConfig());

    await expect(saveTeamConfigAtRevision(baseConfig({ state_revision: 2, workers: [workerWith({ remote })] }), 1, cwd))
      .resolves.toBe(true);
    expect(readConfigFile().workers[0].remote).toEqual(remote);
    await expect(readTeamConfig(teamName, cwd)).resolves.toMatchObject({ workers: [expect.objectContaining({ remote })] });
  });

  it('refuses to save a malformed remote field and leaves the config at its revision', async () => {
    writeJson(configPath(), baseConfig());
    const malformed = workerWith({ remote: { ...remote, worker_id: 'worker-1' } });

    await expect(saveTeamConfigAtRevision(baseConfig({ state_revision: 2, workers: [malformed] }), 1, cwd))
      .rejects.toThrow('invalid_persisted_state');
    expect(readConfigFile()).toMatchObject({ state_revision: 1 });
  });

  it('rejects a persisted config with a malformed remote field as invalid_persisted_state', async () => {
    writeJson(configPath(), baseConfig({
      workers: [workerWith({ remote: { ...remote, workspace: '' } })],
    }));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });
});

describe('merging duplicate worker entries', () => {
  it('keeps the remote field of a duplicate when the winning entry is local', () => {
    const result = canonicalizeWorkers([
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1' },
      { name: 'worker-1', index: 2, role: 'executor', assigned_tasks: [], remote },
    ]);

    expect(result.workers).toHaveLength(1);
    expect(result.workers[0].remote).toEqual(remote);
  });

  it('keeps the remote field of the winning entry when the duplicate is local', () => {
    const result = canonicalizeWorkers([
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%2', remote },
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
    ]);

    expect(result.workers).toHaveLength(1);
    expect(result.workers[0].remote).toEqual(remote);
  });

  it('leaves a local worker without a remote field as it was', () => {
    const worker = { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1' };

    const result = canonicalizeWorkers([worker]);

    expect(result.workers).toEqual([worker]);
    expect(result.workers[0]).not.toHaveProperty('remote');
  });

  it('leaves a duplicate of local workers without a remote field', () => {
    const result = canonicalizeWorkers([
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1' },
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
    ]);

    expect(result.workers).toHaveLength(1);
    expect(result.workers[0].remote).toBeUndefined();
  });
});
