/**
 * Tests of worker_probe on the remote host: the request shape, the checks that refuse a host, the start check of the agent,
 * and the answer. Each test runs in a temporary config root with a real git repository; the host facts are passed in as fakes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import { getRuntimePackageVersion } from '../../lib/version.js';
import type { PluginConfig } from '../../shared/types.js';
import { workerProbe, type WorkerProbeDeps } from '../remote-host-probe.js';

const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE'] as const;
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Test Committer',
  GIT_COMMITTER_EMAIL: 'committer@example.invalid',
};
const UNKNOWN_COMMIT = 'f'.repeat(40);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUIRED_VARIABLE = 'PROBE_TEST_REQUIRED_VARIABLE';
const savedEnv = new Map<string, string | undefined>();

let root: string;
let repo: string;
let firstCommit: string;
let secondCommit: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
}

function makeRepo(): void {
  repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q']);
  writeFileSync(join(repo, 'README.md'), 'first\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-q', '-m', 'first']);
  firstCommit = git(repo, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(repo, 'README.md'), 'second\n');
  git(repo, ['commit', '-q', '-am', 'second']);
  secondCommit = git(repo, ['rev-parse', 'HEAD']).trim();
}

function trust(paths: string[]): void {
  writeFileSync(join(root, 'remote-workspaces.json'), JSON.stringify(paths));
}

function setCeiling(mode: string): void {
  writeFileSync(join(root, 'remote-ceiling.json'), JSON.stringify({ permission_mode: mode }));
}

/** Declares a required variable in the project config of the repository, so the start check has a finding to make. */
function requireVariable(name: string): void {
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'omc.jsonc'), JSON.stringify({ requires: { env: [name] } }));
}

function probeRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    grant: 'alpha',
    workspace: repo,
    commits: [secondCommit, firstCommit],
    check: { agent: 'claude', model: null, effort: null, role: null },
    ...overrides,
  };
}

function deps(overrides: Partial<WorkerProbeDeps> = {}): WorkerProbeDeps {
  return {
    env: {},
    hasBinary: () => true,
    resolveBinaryPath: (agentType) => `/opt/agents/${agentType}`,
    loadPluginConfig: (): PluginConfig => ({}),
    loadRouting: async () => undefined,
    resolveLeaderBranch: () => 'main',
    ...overrides,
  };
}

/** The code of the RemoteError the probe rejects with, or undefined when it resolves or fails otherwise. */
async function codeOf(run: Promise<unknown>): Promise<string | undefined> {
  try {
    await run;
  } catch (error) {
    return error instanceof RemoteError ? error.code : undefined;
  }
  return undefined;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-probe-')));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  process.env.OMC_HOME = root;
  const home = join(root, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  makeRepo();
  trust([repo]);
  setCeiling('bypassPermissions');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  rmSync(root, { recursive: true, force: true });
});

describe('the request shape', () => {
  // The cases are functions: secondCommit is set in beforeEach, after this table is built.
  it.each([
    ['a relative workspace', () => ({ workspace: 'repo' })],
    ['no commits', () => ({ commits: [] })],
    ['more than 500 commits', () => ({ commits: Array.from({ length: 501 }, () => secondCommit) })],
    ['a short commit hash', () => ({ commits: [secondCommit.slice(0, 12)] })],
    ['an upper-case commit hash', () => ({ commits: [secondCommit.toUpperCase()] })],
    ['a check without an agent', () => ({ check: { model: null, effort: null, role: null } })],
    ['an unknown agent', () => ({ check: { agent: 'no-such-agent', model: null, effort: null, role: null } })],
    ['a model that is not a string', () => ({ check: { agent: 'claude', model: 3, effort: null, role: null } })],
  ])('refuses %s with bad_request', async (_name, overrides) => {
    expect(await codeOf(workerProbe(probeRequest(overrides()), deps()))).toBe('bad_request');
  });
});

describe('the host checks', () => {
  it('refuses a host whose ceiling is default, not bypassPermissions', async () => {
    setCeiling('default');
    expect(await codeOf(workerProbe(probeRequest(), deps()))).toBe('worker_needs_bypass_ceiling');
  });

  it.each(['git', 'tmux'])('refuses a host without %s', async (binary) => {
    const lacking = deps({ hasBinary: (name) => name !== binary });
    expect(await codeOf(workerProbe(probeRequest(), lacking))).toBe('capability_unsupported');
  });

  it('refuses a workspace that is not on the trusted list', async () => {
    trust([]);
    expect(await codeOf(workerProbe(probeRequest(), deps()))).toBe('workspace_not_trusted');
  });

  it('refuses a directory inside the repository that is not its root', async () => {
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    expect(await codeOf(workerProbe(probeRequest({ workspace: sub }), deps()))).toBe('not_a_git_repository');
  });
});

describe('the answer', () => {
  it('answers for a trusted repository with the host identity and the first known commit', async () => {
    const answer = await workerProbe(probeRequest({ commits: [UNKNOWN_COMMIT, firstCommit, secondCommit] }), deps());
    expect(answer).toEqual({
      event: 'worker_probe',
      protocol: 2,
      omc_version: getRuntimePackageVersion(),
      host_id: expect.stringMatching(UUID_PATTERN),
      base: firstCommit,
      warnings: [],
    });
  });

  it('answers a null base when no commit of the list is in the repository', async () => {
    const answer = await workerProbe(probeRequest({ commits: [UNKNOWN_COMMIT] }), deps());
    expect(answer.base).toBeNull();
  });

  it('answers the same host identity on every call', async () => {
    const first = await workerProbe(probeRequest(), deps());
    const second = await workerProbe(probeRequest(), deps());
    expect(second.host_id).toBe(first.host_id);
    expect(existsSync(join(root, 'remote-host-id'))).toBe(true);
  });

  it('creates no worker directory', async () => {
    await workerProbe(probeRequest(), deps());
    expect(existsSync(join(root, 'remote-workers'))).toBe(false);
  });
});

describe('the start check', () => {
  it('refuses a missing agent program with worker_preflight_failed when OMC_TEAM_PREFLIGHT is 1, and creates no worker directory', async () => {
    const missing = deps({
      env: { OMC_TEAM_PREFLIGHT: '1' },
      resolveBinaryPath: () => {
        throw new Error('claude is not installed');
      },
    });
    expect(await codeOf(workerProbe(probeRequest(), missing))).toBe('worker_preflight_failed');
    expect(existsSync(join(root, 'remote-workers'))).toBe(false);
  });

  it('refuses a missing agent program with agent_unavailable when the start check is off', async () => {
    const missing = deps({
      resolveBinaryPath: () => {
        throw new Error('claude is not installed');
      },
    });
    expect(await codeOf(workerProbe(probeRequest(), missing))).toBe('agent_unavailable');
  });

  it('lets a problem unrelated to the agent binary through when OMC_TEAM_PREFLIGHT is 0', async () => {
    requireVariable(REQUIRED_VARIABLE);
    const answer = await workerProbe(probeRequest(), deps({ env: { OMC_TEAM_PREFLIGHT: '0' } }));
    expect(answer.event).toBe('worker_probe');
  });

  it('refuses the same problem with worker_preflight_failed when OMC_TEAM_PREFLIGHT is 1', async () => {
    requireVariable(REQUIRED_VARIABLE);
    expect(await codeOf(workerProbe(probeRequest(), deps({ env: { OMC_TEAM_PREFLIGHT: '1' } })))).toBe('worker_preflight_failed');
  });

  it('returns the warnings of the start check when OMC_TEAM_PREFLIGHT is 1', async () => {
    const answer = await workerProbe(
      probeRequest({ check: { agent: 'codex', model: null, effort: null, role: null } }),
      deps({ env: { OMC_TEAM_PREFLIGHT: '1', OMC_TEAM_PREFLIGHT_SKIP: 'no-such-check' } }),
    );
    expect(answer.warnings.filter((warning) => warning.code === 'preflight_skip_unknown')).toHaveLength(1);
  });
});
