import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { readRevisionedTeamConfig, readTeamConfig, saveTeamConfigAtRevision } from '../monitor.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { TeamConfig } from '../types.js';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;
const teamName = 'read-guard-team';
const configPath = () => absPath(cwd, TeamPaths.config(teamName));
const manifestPath = () => absPath(cwd, TeamPaths.manifest(teamName));

function revisionedConfig(stateRevision: number): TeamConfig {
  return {
    name: teamName,
    task: 'read guard test',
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
    state_revision: stateRevision,
  } as TeamConfig;
}

function writeAt(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'team-read-guards-'));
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

describe('team config reads with corrupt or foreign manifest state', () => {
  it('rejects a revisioned config when manifest.json is corrupt', async () => {
    writeAt(configPath(), JSON.stringify(revisionedConfig(1)));
    writeAt(manifestPath(), '{broken');

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it('rejects a manifest.json holding null instead of crashing on it', async () => {
    writeAt(manifestPath(), 'null');

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it('rejects a manifest.json holding null beside a revisioned config', async () => {
    writeAt(configPath(), JSON.stringify(revisionedConfig(1)));
    writeAt(manifestPath(), 'null');

    await expect(readRevisionedTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });

  it('rejects a manifest-only record that names another team', async () => {
    writeAt(manifestPath(), JSON.stringify({
      name: 'other-team',
      task: 't',
      worker_count: -1,
      workers: 'bad',
      created_at: 'not-a-date',
      tmux_session: '',
    }));

    await expect(readTeamConfig(teamName, cwd)).rejects.toThrow('invalid_persisted_state');
  });
});

describe('saveTeamConfigAtRevision must advance the revision', () => {
  beforeEach(() => {
    writeAt(configPath(), JSON.stringify(revisionedConfig(5)));
  });

  it.each([0, 5])('rejects state_revision %i written against expected revision 5', async (stateRevision) => {
    await expect(saveTeamConfigAtRevision({ ...revisionedConfig(stateRevision), next_task_id: 99 }, 5, cwd))
      .rejects.toThrow('stale_state_revision');

    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toMatchObject({ state_revision: 5, next_task_id: 1 });
  });

  it('accepts a write that advances the revision by one', async () => {
    await expect(saveTeamConfigAtRevision({ ...revisionedConfig(6), next_task_id: 2 }, 5, cwd)).resolves.toBe(true);

    expect(JSON.parse(readFileSync(configPath(), 'utf8'))).toMatchObject({ state_revision: 6, next_task_id: 2 });
  });
});
