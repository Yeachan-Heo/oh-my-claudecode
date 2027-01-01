import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveTeamStartupPlan, startTeamV2 } from '../runtime-v2.js';
import type { StartTeamV2Config } from '../runtime-v2.js';
import { teamProfilesPath } from '../routing-state.js';

const deps = {
  pluginConfig: {},
  env: {},
  resolveBinaryPath: (agentType: string) => `/fake/bin/${agentType}`,
  resolveLeaderBranch: () => 'feature/startup-plan',
};

function makeConfig(cwd: string): StartTeamV2Config {
  return {
    teamName: 'startup-plan',
    workerCount: 2,
    agentTypes: ['codex'],
    tasks: [
      { subject: 'Implement parser', description: 'Write the parser.', role: 'executor' },
      { subject: 'Review parser', description: 'Review the parser.', role: 'reviewer' },
    ],
    workerRoles: ['executor', 'reviewer'],
    cwd,
  };
}

const trackRecordEntry = (completions: number) => ({ completions, failures: 0, reopened: 0, total_ms: 0 });

function git(cwd: string, args: string[]): void {
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

// A folder outside git, with a workspace marker when given, and one git repository with one commit per name.
function makeWorkspace(marker: object | undefined, repos: string[]): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-startup-workspace-')));
  if (marker !== undefined) writeFileSync(join(root, '.omc-workspace'), JSON.stringify(marker));
  for (const name of repos) {
    const repo = join(root, name);
    mkdirSync(repo);
    git(repo, ['init', '-q']);
    writeFileSync(join(repo, 'README.md'), `${name}\n`);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'Initial commit']);
  }
  return root;
}

describe('resolveTeamStartupPlan', () => {
  it('assigns each role-matched task to the worker with that role', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-plan-'));
    const plan = resolveTeamStartupPlan(makeConfig(cwd), deps);

    expect(plan.startupByWorker.get('worker-1')).toBe(0);
    expect(plan.startupByWorker.get('worker-2')).toBe(1);
  });

  it('reads a worker trust under the role its startup task stores it with, not the configured role', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-plan-'));
    const config: StartTeamV2Config = {
      teamName: 'startup-plan',
      workerCount: 2,
      agentTypes: ['codex'],
      tasks: [
        { subject: 'Implement parser', description: 'Add the parser.' },
        { subject: 'Implement lexer', description: 'Add the lexer.' },
      ],
      workerRoles: ['codex', 'codex'],
      cwd,
    };
    const plan = resolveTeamStartupPlan(config, {
      ...deps,
      routing: { profiles: {}, trackRecord: { 'codex:executor': trackRecordEntry(11) } },
    });

    expect(plan.startupAssignments.get('worker-1')?.role).toBe('executor');
    expect(plan.workerTrust.get('worker-1')).toBe('proven');
  });

  it('reads a worker trust under the CLI its startup task is routed to', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-plan-'));
    const config: StartTeamV2Config = {
      teamName: 'startup-plan',
      workerCount: 1,
      agentTypes: ['codex'],
      tasks: [{ subject: 'Implement parser', description: 'Add the parser.', role: 'executor' }],
      cwd,
    };
    const plan = resolveTeamStartupPlan(config, {
      ...deps,
      pluginConfig: { team: { roleRouting: { executor: { provider: 'claude' } } } },
      routing: { profiles: {}, trackRecord: { 'claude:executor': trackRecordEntry(11) } },
    });

    expect(plan.startupAssignments.get('worker-1')?.agentType).toBe('claude');
    expect(plan.workerTrust.get('worker-1')).toBe('proven');
  });

  it.each([
    ['without track record', undefined],
    ['with track record', { profiles: {}, trackRecord: {} }],
  ])('allocates by configured role when tasks are listed in reverse order, %s', (_label, routing) => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-plan-'));
    const config: StartTeamV2Config = {
      teamName: 'startup-plan',
      workerCount: 2,
      agentTypes: ['codex'],
      tasks: [
        { subject: 'Review parser', description: 'Review the parser.', role: 'reviewer' },
        { subject: 'Implement parser', description: 'Add the parser.', role: 'executor' },
      ],
      workerRoles: ['executor', 'reviewer'],
      cwd,
    };
    const plan = resolveTeamStartupPlan(config, { ...deps, routing });

    expect(plan.startupByWorker.get('worker-2')).toBe(0);
    expect(plan.startupByWorker.get('worker-1')).toBe(1);
  });

  it('has no side effects: it creates no team state under cwd', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-plan-'));
    resolveTeamStartupPlan(makeConfig(cwd), deps);

    expect(existsSync(join(cwd, '.omc'))).toBe(false);
  });

  it('refuses a Codex worker reached through role routing under a sandbox with the stack base', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-sandbox-'));
    const config: StartTeamV2Config = {
      teamName: 'startup-plan',
      workerCount: 1,
      agentTypes: ['claude'],
      tasks: [{ subject: 'Implement parser', description: 'Add the parser.', role: 'executor' }],
      cwd,
    };
    const sandboxed = {
      ...deps,
      env: { OMC_SANDBOX_MODE: 'workspace-write', OMC_TEAM_STACK_BASE: '1' },
      pluginConfig: { team: { ops: { worktreeMode: 'named' as const }, roleRouting: { executor: { provider: 'codex' as const } } } },
    };

    expect(() => resolveTeamStartupPlan(config, sandboxed)).toThrow(
      /OMC_SANDBOX_MODE=workspace-write cannot run a worktree worker under OMC_TEAM_STACK_BASE=1/,
    );
    expect(() => resolveTeamStartupPlan(config, { ...sandboxed, pluginConfig: { team: { ops: { worktreeMode: 'named' } } } })).not.toThrow();
  });

  it('gives two repositories the named worktree mode and writes no team state', () => {
    const workspace = makeWorkspace({}, ['backend', 'frontend']);
    const plan = resolveTeamStartupPlan({ ...makeConfig(workspace), repos: ['backend', 'frontend'] }, deps);

    expect(plan.worktreeMode).toBe('named');
    expect(plan.workspaceMode).toBe('worktree');
    expect(plan.workspaceRepos?.map((repo) => repo.name)).toEqual(['backend', 'frontend']);
    expect(plan.workspaceRepos?.[0]?.repoRoot).toBe(join(workspace, 'backend'));
    expect(existsSync(join(workspace, '.omc'))).toBe(false);
  });

  it('takes every repository the marker lists when the start is in the parent folder', () => {
    const workspace = makeWorkspace({ repos: ['backend', 'frontend'] }, ['backend', 'frontend']);
    const plan = resolveTeamStartupPlan(makeConfig(workspace), {
      ...deps,
      pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
    });

    expect(plan.workspaceRepos?.map((repo) => repo.name)).toEqual(['backend', 'frontend']);
    expect(plan.workspaceRepos?.[1]?.repoRoot).toBe(join(workspace, 'frontend'));
  });

  it('gives no repositories to a start inside one repository of the workspace', () => {
    const workspace = makeWorkspace({ repos: ['backend', 'frontend'] }, ['backend', 'frontend']);
    const plan = resolveTeamStartupPlan(makeConfig(join(workspace, 'backend')), {
      ...deps,
      pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
    });

    expect(plan.worktreeMode).toBe('named');
    expect(plan.workspaceRepos).toBeUndefined();
  });

  it('refuses --repos in a folder without a workspace marker', () => {
    const workspace = makeWorkspace(undefined, ['backend', 'frontend']);

    expect(() => resolveTeamStartupPlan({ ...makeConfig(workspace), repos: ['backend', 'frontend'] }, deps))
      .toThrow(/^workspace_marker_required: /);
  });

  it('refuses worker copies outside git when neither --repos nor the marker names the repositories', () => {
    const workspace = makeWorkspace({}, ['backend', 'frontend']);

    expect(() => resolveTeamStartupPlan(makeConfig(workspace), {
      ...deps,
      pluginConfig: { team: { ops: { worktreeMode: 'named' } } },
    })).toThrow(/^workspace_repos_required: /);
  });

  it.each([
    ['the team PR flow', { OMC_TEAM_PR_FLOW: '1' }],
    ['the stacked task base', { OMC_TEAM_STACK_BASE: '1' }],
  ])('refuses --repos combined with %s', (_label, env) => {
    const workspace = makeWorkspace({}, ['backend', 'frontend']);

    expect(() => resolveTeamStartupPlan({ ...makeConfig(workspace), repos: ['backend', 'frontend'] }, { ...deps, env }))
      .toThrow(/^workspace_repos_unsupported: /);
  });

  it('startTeamV2 rejects with the profiles path before any side effect when the routing file is corrupt', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'omc-startup-corrupt-'));
    const profilesPath = teamProfilesPath(cwd);
    mkdirSync(dirname(profilesPath), { recursive: true });
    writeFileSync(profilesPath, '{not json');
    vi.stubEnv('OMC_TEAM_TRACK_RECORD', '1');

    try {
      await expect(startTeamV2({ ...makeConfig(cwd), pluginConfig: {} }))
        .rejects.toThrow(profilesPath);
      expect(existsSync(join(cwd, '.omc', 'state'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
