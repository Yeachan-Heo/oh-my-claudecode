import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { absPath, TeamPaths } from '../state-paths.js';
import { commitRevisioned } from '../team-config-commit.js';
import type { TeamConfig } from '../types.js';

const teamName = 'config-commit-team';
const serverA = { socket_path: '/tmp/omc-config-commit-a.sock', server_pid: 12345, process_started_at: 'server-start-a' };
const serverB = { socket_path: '/tmp/omc-config-commit-b.sock', server_pid: 23456, process_started_at: 'server-start-b' };

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;

const configPath = (): string => absPath(cwd, TeamPaths.config(teamName));
const manifestPath = (): string => absPath(cwd, TeamPaths.manifest(teamName));

function baseConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: teamName,
    task: 'config commit test',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-12-31T00:00:00.000Z',
    tmux_session: 'config-commit-team:0',
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    ...overrides,
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function readConfigFile(): TeamConfig {
  return JSON.parse(readFileSync(configPath(), 'utf8')) as TeamConfig;
}

beforeEach(() => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'team-config-commit-')));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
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

describe('commitRevisioned', () => {
  it('writes the planned config at the next revision and returns what the plan asked back', async () => {
    writeJson(configPath(), baseConfig());

    const result = await commitRevisioned(teamName, cwd, (config) => ({
      config: { ...config, resize_hook_name: 'resize' },
      info: 'planned',
    }));

    expect(result).toMatchObject({ info: 'planned', config: { state_revision: 2, resize_hook_name: 'resize' } });
    expect(readConfigFile()).toMatchObject({ state_revision: 2, resize_hook_name: 'resize' });
  });

  it('writes nothing for a plan that refuses, and nothing for a plan that leaves the config unchanged', async () => {
    writeJson(configPath(), baseConfig());

    const refusal = { reason: 'instance_mismatch', message: 'Team was replaced.' };
    await expect(commitRevisioned(teamName, cwd, () => ({ refused: refusal }))).resolves.toEqual({ refused: refusal });
    await expect(commitRevisioned(teamName, cwd, () => ({ unchanged: 'same' }))).resolves.toEqual({ unchanged: 'same' });

    expect(readConfigFile()).toMatchObject({ state_revision: 1 });
  });

  it('plans again on the fresh copy after a lost revision race and keeps the change of the other writer', async () => {
    writeJson(configPath(), baseConfig());
    const seen: number[] = [];

    const result = await commitRevisioned(teamName, cwd, (config) => {
      seen.push(config.next_task_id);
      // Another writer commits between this read and the save of this write, so the save loses its revision race.
      if (seen.length === 1) writeJson(configPath(), baseConfig({ next_task_id: 5, state_revision: 2 }));
      return { config: { ...config, resize_hook_name: 'mine' }, info: null };
    });

    expect(seen).toEqual([1, 5]);
    expect(result).toMatchObject({ config: { state_revision: 3, next_task_id: 5, resize_hook_name: 'mine' } });
    expect(readConfigFile()).toMatchObject({ state_revision: 3, next_task_id: 5, resize_hook_name: 'mine' });
  });

  it('writes a tmux server change only when the caller authorizes it with hostRebind', async () => {
    writeJson(configPath(), baseConfig({ tmux_server_identity: serverA }));
    writeJson(manifestPath(), { schema_version: 2, name: teamName, tmux_server_identity: serverA });
    const rebound = (config: TeamConfig) => ({ config: { ...config, tmux_server_identity: serverB }, info: null });

    await expect(commitRevisioned(teamName, cwd, rebound)).rejects.toThrow('tmux_server_identity_immutable');
    expect(readConfigFile()).toMatchObject({ state_revision: 1, tmux_server_identity: serverA });

    const result = await commitRevisioned(teamName, cwd, rebound, { hostRebind: { from: serverA } });

    expect(result).toMatchObject({ config: { state_revision: 2, tmux_server_identity: serverB } });
    expect(readConfigFile()).toMatchObject({ state_revision: 2, tmux_server_identity: serverB });
    expect(JSON.parse(readFileSync(manifestPath(), 'utf8')).tmux_server_identity).toEqual(serverB);
  });
});
