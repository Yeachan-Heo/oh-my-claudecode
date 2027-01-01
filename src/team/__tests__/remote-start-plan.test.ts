import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { projectSshHostsPath } from '../../lib/ssh-hosts.js';
import { resolveTeamStartupPlan, startTeamV2 } from '../runtime-v2.js';
import type { StartTeamV2Config, TeamStartupPlanDeps } from '../runtime-v2.js';
import { teamStateRoot } from '../state-paths.js';
import { getDefaultModelMedium } from '../../config/models.js';

const TEAM = 'remote-team';
const REPOS = ['backend', 'frontend'];

const USER_REGISTRY = [
  { name: 'build', host: 'build.example.com', root: '/srv/app' },
  { name: 'bare', host: 'bare.example.com' },
];

let home: string;
let sshLog: string;
const madeDirs: string[] = [];

function rootDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  madeDirs.push(dir);
  return dir;
}

// A fake ssh on the PATH records each call. A remote start that reached ssh would leave the log behind.
beforeEach(() => {
  const base = rootDir('omc-remote-start-');
  home = join(base, 'home');
  mkdirSync(home);
  const bin = join(base, 'bin');
  mkdirSync(bin);
  sshLog = join(base, 'ssh.log');
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\necho called >> "${sshLog}"\nexit 255\n`, { mode: 0o755 });
  writeFileSync(join(home, 'ssh-hosts.json'), JSON.stringify(USER_REGISTRY));
  vi.stubEnv('OMC_HOME', home);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
});

afterEach(() => {
  try {
    vi.unstubAllEnvs();
  } finally {
    for (const dir of madeDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
});

function deps(overrides: Partial<TeamStartupPlanDeps> = {}): TeamStartupPlanDeps {
  return {
    pluginConfig: {},
    env: {},
    resolveBinaryPath: (agentType) => `/fake/bin/${agentType}`,
    resolveLeaderBranch: () => 'feature/remote-start',
    ...overrides,
  };
}

function config(cwd: string, overrides: Partial<StartTeamV2Config> = {}): StartTeamV2Config {
  return {
    teamName: TEAM,
    workerCount: 2,
    agentTypes: ['claude', 'codex'],
    tasks: [],
    cwd,
    workerHosts: [undefined, { name: 'build' }],
    ...overrides,
  };
}

// No team directory and no ssh call: the refusal happens before either.
function expectNothingStarted(cwd: string): void {
  expect(existsSync(teamStateRoot(cwd, TEAM))).toBe(false);
  expect(existsSync(sshLog)).toBe(false);
}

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

// A folder outside git with a workspace marker that names both repositories, and one git repository per name.
function workspaceNamingRepos(): string {
  const root = rootDir('omc-remote-start-workspace-');
  writeFileSync(join(root, '.omc-workspace'), JSON.stringify({ repos: REPOS }));
  for (const name of REPOS) {
    const repo = join(root, name);
    mkdirSync(repo);
    git(repo, ['init', '-q']);
    writeFileSync(join(repo, 'README.md'), `${name}\n`);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'Initial commit']);
  }
  return root;
}

describe('resolveTeamStartupPlan: remote workers', () => {
  it('takes the host from the user registry, and its root when the worker names no workspace', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const plan = resolveTeamStartupPlan(config(cwd), deps());

    expect(plan.workerHosts).toEqual([undefined, { name: 'build', workspace: '/srv/app' }]);
    expect(plan.worktreeMode).toBe('named');
    expect(plan.workspaceMode).toBe('worktree');
    expect(existsSync(teamStateRoot(cwd, TEAM))).toBe(false);
    expect(existsSync(sshLog)).toBe(false);
  });

  it('keeps the workspace the worker names over the registry root', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const plan = resolveTeamStartupPlan(
      config(cwd, { workerHosts: [undefined, { name: 'build', workspace: '/srv/other' }] }),
      deps(),
    );

    expect(plan.workerHosts).toEqual([undefined, { name: 'build', workspace: '/srv/other' }]);
  });

  it('refuses a relative workspace before any team state', () => {
    const cwd = rootDir('omc-remote-start-cwd-');

    expect(() => resolveTeamStartupPlan(
      config(cwd, { workerHosts: [undefined, { name: 'build', workspace: 'srv/app' }] }),
      deps(),
    )).toThrow('The workspace of host "build" must be an absolute path on that host.');
    expectNothingStarted(cwd);
  });

  it('refuses a host that has no workspace from the worker or the registry', () => {
    const cwd = rootDir('omc-remote-start-cwd-');

    expect(() => resolveTeamStartupPlan(config(cwd, { workerHosts: [undefined, { name: 'bare' }] }), deps()))
      .toThrow('Host "bare" has no workspace: give the worker a path or set "root" in the user registry.');
    expectNothingStarted(cwd);
  });

  it('refuses more hosts than workers', () => {
    const cwd = rootDir('omc-remote-start-cwd-');

    expect(() => resolveTeamStartupPlan(config(cwd, { workerCount: 1, workerHosts: [undefined, { name: 'build' }] }), deps()))
      .toThrow('workerHosts lists 2 workers, but the team has 1.');
    expectNothingStarted(cwd);
  });

  it('refuses a host that only the project registry names', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const path = projectSshHostsPath(cwd);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify([{ name: 'api', host: 'api.example.com', root: '/srv/api' }]));

    expect(() => resolveTeamStartupPlan(config(cwd, { workerHosts: [undefined, { name: 'api' }] }), deps()))
      .toThrow('Host "api" comes from the project registry. Add it to your user registry to run workers on it.');
    expectNothingStarted(cwd);
  });

  it('refuses a name that no registry holds', () => {
    const cwd = rootDir('omc-remote-start-cwd-');

    expect(() => resolveTeamStartupPlan(config(cwd, { workerHosts: [undefined, { name: 'ghost' }] }), deps()))
      .toThrow('Host "ghost" is not in the user ssh registry.');
    expectNothingStarted(cwd);
  });

  it('refuses a host for a session switched off-record, as remote_task does', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const sessionId = 'remote-start-off-record';
    const env = { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(home, 'jev'), CLAUDE_CODE_SESSION_ID: sessionId };
    expect(setOffRecord({ sessionId, offRecord: true }, env)).toBe(true);

    expect(() => resolveTeamStartupPlan(config(cwd), deps({ env })))
      .toThrow('This session is off-record, so no worker is started on "build".');
    expectNothingStarted(cwd);
  });

  it.each<[string, Partial<StartTeamV2Config>, NodeJS.ProcessEnv, string]>([
    ['auto-merge', { autoMerge: true }, {}, 'Remote workers cannot be combined with auto-merge.'],
    ['the team PR flow', {}, { OMC_TEAM_PR_FLOW: '1' }, 'Remote workers cannot be combined with OMC_TEAM_PR_FLOW=1.'],
    ['the stacked task base', {}, { OMC_TEAM_STACK_BASE: '1' }, 'Remote workers cannot be combined with OMC_TEAM_STACK_BASE=1.'],
    ['a resumed branch', {}, { OMC_TEAM_RESUME_BRANCH: 'feature/old' }, 'Remote workers cannot be combined with OMC_TEAM_RESUME_BRANCH.'],
    ['a container backend', {}, { OMC_TEAM_EXECUTION_BACKEND: 'docker' }, 'Remote workers cannot be combined with a container backend.'],
    ['--repos', { repos: ['api', 'web'] }, {}, 'Remote workers cannot be combined with --repos.'],
  ])('refuses a remote worker with %s before any team state or ssh call', (_label, overrides, env, message) => {
    const cwd = rootDir('omc-remote-start-cwd-');

    expect(() => resolveTeamStartupPlan(config(cwd, overrides), deps({ env }))).toThrow(message);
    expectNothingStarted(cwd);
  });

  it('refuses the repositories a workspace marker names, once the copies are resolved', () => {
    const workspace = workspaceNamingRepos();

    expect(() => resolveTeamStartupPlan(
      config(workspace, { workerHosts: [undefined, { name: 'build', workspace: '/srv/app' }] }),
      deps({ pluginConfig: { team: { ops: { worktreeMode: 'named' } } } }),
    )).toThrow('Remote workers cannot be combined with --repos.');
    expectNothingStarted(workspace);
  });

  it('refuses a custom provider on a remote worker', () => {
    const cwd = rootDir('omc-remote-start-cwd-');

    expect(() => resolveTeamStartupPlan(
      config(cwd, { workerCount: 1, agentTypes: ['mycli'], workerHosts: [{ name: 'build' }] }),
      deps({
        pluginConfig: { team: { customProviders: { mycli: { binary: 'mycli' } } } },
        env: { OMC_TEAM_CUSTOM_PROVIDERS: '1' },
      }),
    )).toThrow('Remote workers cannot be combined with a custom provider.');
    expectNothingStarted(cwd);
  });

  it('refuses a CLI account on a remote worker', () => {
    const cwd = rootDir('omc-remote-start-cwd-');

    expect(() => resolveTeamStartupPlan(
      config(cwd, {
        workerCount: 1,
        agentTypes: ['codex'],
        tasks: [{ subject: 'Implement parser', description: 'Add the parser.', role: 'executor' }],
        workerHosts: [{ name: 'build' }],
      }),
      deps({
        pluginConfig: {
          team: {
            accounts: [{ id: 'work', type: 'cli', key: { dir: '/srv/codex-work' } }],
            roleRouting: { executor: { provider: 'codex', account: 'work' } },
          },
        },
      }),
    )).toThrow('Remote workers cannot be combined with a CLI account.');
    expectNothingStarted(cwd);
  });

  it('does not look up the binary of a codex worker that runs on a host', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const resolveBinaryPath = vi.fn((agentType: string) => {
      if (agentType === 'codex') throw new Error('codex: not found');
      return `/fake/bin/${agentType}`;
    });

    const plan = resolveTeamStartupPlan(config(cwd), deps({ resolveBinaryPath }));

    expect(plan.missingBinaryReasons).toEqual([]);
    expect(resolveBinaryPath.mock.calls.map(([agentType]) => agentType)).toEqual(['claude']);
    expect(plan.workerHosts?.[1]).toEqual({ name: 'build', workspace: '/srv/app' });
  });

  it('keeps a plan without remote workers as it was', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const resolveBinaryPath = vi.fn((agentType: string) => `/fake/bin/${agentType}`);

    const plan = resolveTeamStartupPlan(config(cwd, { workerHosts: [undefined, undefined] }), deps({ resolveBinaryPath }));

    expect(plan).not.toHaveProperty('workerHosts');
    expect(plan.worktreeMode).toBe('disabled');
    expect(resolveBinaryPath.mock.calls.map(([agentType]) => agentType)).toEqual(['claude', 'codex']);
    expectNothingStarted(cwd);
  });

  it('startTeamV2 probes the host before any team state, and stops when the host does not answer', async () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    git(cwd, ['init', '-q']);
    writeFileSync(join(cwd, 'README.md'), 'remote\n');
    git(cwd, ['add', '.']);
    git(cwd, ['commit', '-q', '-m', 'Initial commit']);

    await expect(startTeamV2(config(cwd, {
      workerCount: 1,
      agentTypes: ['claude'],
      workerHosts: [{ name: 'build' }],
      pluginConfig: {},
    }))).rejects.toThrow('did not answer');
    expect(existsSync(teamStateRoot(cwd, TEAM))).toBe(false);
    // The fake ssh is called once: the probe. Nothing is prepared or started on the host.
    expect(readFileSync(sshLog, 'utf8')).toBe('called\n');
  });
});

describe('resolveTeamStartupPlan: model of a remote worker', () => {
  it("gives a local worker the leader's default model and keeps it off a remote worker", () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const plan = resolveTeamStartupPlan(
      config(cwd, { agentTypes: ['claude', 'claude'] }),
      deps({ env: { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_MODEL: 'leader-model' } }),
    );

    expect(plan.startupAssignments.get('worker-1')?.model).toBe('leader-model');
    expect(plan.startupAssignments.get('worker-2')?.model).toBeUndefined();
    expectNothingStarted(cwd);
  });

  it('sends the model set for its role to a remote worker', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const plan = resolveTeamStartupPlan(
      config(cwd, {
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Implement parser', description: 'Add the parser.', role: 'executor' }],
        workerHosts: [{ name: 'build' }],
      }),
      deps({
        env: { ANTHROPIC_MODEL: 'leader-model' },
        pluginConfig: { team: { roleRouting: { executor: { provider: 'claude', model: 'role-model' } } } },
      }),
    );

    expect(plan.startupAssignments.get('worker-1')?.model).toBe('role-model');
    expectNothingStarted(cwd);
  });

  it('sends no model to a remote worker whose role names none in team.roleRouting', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const plan = resolveTeamStartupPlan(
      config(cwd, {
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Implement parser', description: 'Add the parser.', role: 'executor' }],
        workerHosts: [{ name: 'build' }],
      }),
      deps(),
    );

    expect(plan.startupAssignments.get('worker-1')?.model).toBeUndefined();
    expectNothingStarted(cwd);
  });

  it('keeps the default model of a local worker whose role names no model', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const plan = resolveTeamStartupPlan(
      config(cwd, {
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Implement parser', description: 'Add the parser.', role: 'executor' }],
        workerHosts: [undefined],
      }),
      deps(),
    );

    expect(plan.startupAssignments.get('worker-1')?.model).toBe(getDefaultModelMedium());
    expectNothingStarted(cwd);
  });

  it('sends a non-Claude model to a remote worker only when its role writes it', () => {
    const cwd = rootDir('omc-remote-start-cwd-');
    const tasks = [{ subject: 'Implement parser', description: 'Add the parser.', role: 'executor' }];
    const remoteCodex = (model: string) => resolveTeamStartupPlan(
      config(cwd, { workerCount: 1, agentTypes: ['codex'], tasks, workerHosts: [{ name: 'build' }] }),
      deps({ pluginConfig: { team: { roleRouting: { executor: { provider: 'codex', model } } } } }),
    );

    // A tier name is not a codex model, so the leader's codex default does not reach the host.
    expect(remoteCodex('MEDIUM').startupAssignments.get('worker-1')?.model).toBeUndefined();
    expect(remoteCodex('gpt-test').startupAssignments.get('worker-1')?.model).toBe('gpt-test');
    expectNothingStarted(cwd);
  });

  it("sends a remote worker the alias of its role's Claude tier, and keeps the leader's model id on a local worker", () => {
    vi.stubEnv('OMC_MODEL_HIGH', '');
    vi.stubEnv('CLAUDE_CODE_BEDROCK_OPUS_MODEL', '');
    vi.stubEnv('ANTHROPIC_DEFAULT_OPUS_MODEL', 'us.anthropic.claude-opus-x');
    const cwd = rootDir('omc-remote-start-cwd-');
    const tasks = [
      { subject: 'Implement parser', description: 'Add the parser.', role: 'executor', owner: 'worker-1' },
      { subject: 'Review parser', description: 'Check the parser.', role: 'executor', owner: 'worker-2' },
    ];
    const plan = resolveTeamStartupPlan(
      config(cwd, { agentTypes: ['claude', 'claude'], tasks }),
      deps({ pluginConfig: { team: { roleRouting: { executor: { provider: 'claude', model: 'HIGH' } } } } }),
    );

    expect(plan.startupAssignments.get('worker-1')?.model).toBe('us.anthropic.claude-opus-x');
    expect(plan.startupAssignments.get('worker-2')?.model).toBe('opus');
    expectNothingStarted(cwd);
  });

  it.each([
    ['HIGH', 'opus', 'OPUS'],
    ['MEDIUM', 'sonnet', 'SONNET'],
    ['LOW', 'haiku', 'HAIKU'],
  ])('sends a remote worker the %s tier of Claude as the %s alias, whatever the leader resolves it to', (tier, alias, family) => {
    vi.stubEnv(`OMC_MODEL_${tier}`, '');
    vi.stubEnv(`CLAUDE_CODE_BEDROCK_${family}_MODEL`, '');
    vi.stubEnv(`ANTHROPIC_DEFAULT_${family}_MODEL`, `us.anthropic.claude-${alias}-x`);
    const cwd = rootDir('omc-remote-start-cwd-');
    const plan = resolveTeamStartupPlan(
      config(cwd, {
        workerCount: 1,
        agentTypes: ['claude'],
        tasks: [{ subject: 'Implement parser', description: 'Add the parser.', role: 'executor', owner: 'worker-1' }],
        workerHosts: [{ name: 'build' }],
      }),
      deps({ pluginConfig: { team: { roleRouting: { executor: { provider: 'claude', model: tier } } } } }),
    );

    expect(plan.startupAssignments.get('worker-1')?.model).toBe(alias);
    expectNothingStarted(cwd);
  });
});
