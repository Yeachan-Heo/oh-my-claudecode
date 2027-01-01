import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { readTeamConfig, saveTeamConfig } from '../monitor.js';
import { teamReadConfig } from '../team-ops.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { TeamConfig, TeamManifestV2, TeamWorkspaceRepo } from '../types.js';

const TEAM = 'demo-team';

function reposFor(cwd: string): TeamWorkspaceRepo[] {
  return [
    { name: 'backend', repo_root: join(cwd, 'backend') },
    { name: 'frontend', repo_root: join(cwd, 'frontend') },
  ];
}

function manifestFor(cwd: string, workspaceRepos?: TeamWorkspaceRepo[]): TeamManifestV2 {
  return {
    schema_version: 2,
    name: TEAM,
    task: 'demo',
    leader: { session_id: 'demo-session', worker_id: 'leader-fixed', role: 'leader' },
    policy: {
      display_mode: 'split_pane',
      worker_launch_mode: 'interactive',
      dispatch_mode: 'hook_preferred_with_fallback',
      dispatch_ack_timeout_ms: 30_000,
    },
    governance: {
      delegation_only: false,
      plan_approval_required: false,
      nested_teams_allowed: false,
      one_team_per_leader_session: false,
      cleanup_requires_all_workers_inactive: true,
    },
    permissions_snapshot: { approval_mode: 'default', sandbox_mode: 'default', network_access: false },
    tmux_session: 'demo-session',
    worker_count: 0,
    workers: [],
    next_task_id: 1,
    created_at: new Date().toISOString(),
    leader_cwd: cwd,
    workspace_mode: 'worktree',
    worktree_mode: 'named',
    leader_pane_id: '%0',
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    ...(workspaceRepos ? { workspace_repos: workspaceRepos } : {}),
  };
}

function writeManifest(cwd: string, manifest: TeamManifestV2): void {
  const manifestPath = absPath(cwd, TeamPaths.manifest(TEAM));
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

describe('workspace_repos in team config', () => {
  let cwd: string;
  let savedHome: string | undefined;
  let savedUserProfile: string | undefined;
  let savedStateDir: string | undefined;

  beforeEach(() => {
    cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-workspace-repos-')));
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    savedStateDir = process.env.OMC_STATE_DIR;
    process.env.HOME = cwd;
    process.env.USERPROFILE = cwd;
    delete process.env.OMC_STATE_DIR;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    rmSync(cwd, { recursive: true, force: true });
  });

  it('reads workspace_repos from the manifest when there is no config.json', async () => {
    const repos = reposFor(cwd);
    writeManifest(cwd, manifestFor(cwd, repos));

    expect((await teamReadConfig(TEAM, cwd))?.workspace_repos).toEqual(repos);
    expect((await readTeamConfig(TEAM, cwd))?.workspace_repos).toEqual(repos);
  });

  it('returns the same workspace_repos after config.json is removed', async () => {
    const repos = reposFor(cwd);
    const config: TeamConfig = {
      name: TEAM,
      task: 'demo',
      agent_type: 'codex',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: 'demo-session',
      next_task_id: 1,
      leader_cwd: cwd,
      workspace_mode: 'worktree',
      worktree_mode: 'named',
      workspace_repos: repos,
      leader_pane_id: '%0',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
    };
    await saveTeamConfig(config, cwd);
    writeManifest(cwd, manifestFor(cwd, repos));

    const withConfig = await teamReadConfig(TEAM, cwd);
    expect(withConfig?.workspace_repos).toEqual(repos);

    unlinkSync(absPath(cwd, TeamPaths.config(TEAM)));
    expect((await teamReadConfig(TEAM, cwd))?.workspace_repos).toEqual(withConfig?.workspace_repos);
  });

  it('does not add a workspace_repos key when the manifest has no such field', async () => {
    writeManifest(cwd, manifestFor(cwd));

    const fromTeamOps = await teamReadConfig(TEAM, cwd);
    const fromMonitor = await readTeamConfig(TEAM, cwd);
    expect(fromTeamOps).not.toBeNull();
    expect(fromMonitor).not.toBeNull();
    expect(Object.hasOwn(fromTeamOps!, 'workspace_repos')).toBe(false);
    expect(Object.hasOwn(fromMonitor!, 'workspace_repos')).toBe(false);
  });
});
