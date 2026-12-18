import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resolveWorkerPermission } from '../worker-permissions.js';
import { buildLaunchArgs } from '../model-contract.js';
import type { CliAgentType } from '../model-contract.js';
import { loadConfig } from '../../config/loader.js';

vi.mock('../../config/loader.js', () => ({
  loadConfig: vi.fn(() => ({ team: {} })),
}));

const PROVIDERS: CliAgentType[] = ['claude', 'codex', 'gemini', 'cursor', 'grok', 'antigravity'];
const ROLES: (string | undefined)[] = ['executor', 'architect', 'critic', 'planner', undefined];

describe('resolveWorkerPermission without OMC_TEAM_WORKER_PERMISSIONS', () => {
  it('keeps the provider bypass for every provider and role', () => {
    for (const agentType of PROVIDERS) {
      for (const role of ROLES) {
        const permission = resolveWorkerPermission({ agentType, role, env: {}, cwd: '/tmp' });
        expect(permission.mode, `${agentType}/${role}`).toBe('bypass');
        expect(permission.flags, `${agentType}/${role}`).toEqual([]);
      }
    }
  });

  it('treats an empty value and the value bypass as the bypass', () => {
    for (const value of ['', '   ', 'bypass']) {
      const permission = resolveWorkerPermission({
        agentType: 'claude',
        role: 'executor',
        env: { OMC_TEAM_WORKER_PERMISSIONS: value },
        cwd: '/tmp',
      });
      expect(permission.mode, value).toBe('bypass');
    }
  });

  it('rejects an unknown value instead of falling back to the bypass', () => {
    expect(() =>
      resolveWorkerPermission({
        agentType: 'claude',
        role: 'executor',
        env: { OMC_TEAM_WORKER_PERMISSIONS: 'yolo' },
        cwd: '/tmp',
      }),
    ).toThrow(/Invalid OMC_TEAM_WORKER_PERMISSIONS/);
  });
});

const GUARDED_ENV: Record<string, string | undefined> = {
  OMC_TEAM_WORKER_PERMISSIONS: 'guarded',
  // An empty plugin root makes resolveOmcCliPrefix return the `omc` binary, so the rules are deterministic.
  CLAUDE_PLUGIN_ROOT: '',
  ANTHROPIC_API_KEY: undefined,
};

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

describe('guarded profile in buildLaunchArgs', () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockReturnValue({ team: {} } as unknown as ReturnType<typeof loadConfig>);
  });
  afterEach(() => {
    vi.mocked(loadConfig).mockReset();
  });

  it('claude: replaces the bypass with acceptEdits, a denied-instead-of-prompt setting and the state root', () => {
    withEnv(GUARDED_ENV, () => {
      expect(
        buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'executor', stateRoot: '/s' }),
      ).toEqual([
        '--permission-mode',
        'acceptEdits',
        '--settings',
        '{"permissions":{"denyInsteadOfPrompting":true}}',
        '--add-dir',
        '/s',
        '--allowedTools',
        'Bash(omc team api:*)',
      ]);
    });
  });

  it('claude: drops the bypass flags a caller passes in extraFlags', () => {
    withEnv(GUARDED_ENV, () => {
      const args = buildLaunchArgs('claude', {
        teamName: 't',
        workerName: 'w',
        cwd: '/tmp',
        role: 'executor',
        stateRoot: '/s',
        extraFlags: ['--dangerously-skip-permissions', '--yolo'],
      });
      expect(args).not.toContain('--dangerously-skip-permissions');
      expect(args).not.toContain('--yolo');
    });
  });

  it('claude: appends the workerAllow rules of the team config to the allowed tools', () => {
    vi.mocked(loadConfig).mockReturnValueOnce({
      team: { workerAllow: ['Bash(npm test:*)', '  ', 'Bash(npx vitest:*)'] },
    } as unknown as ReturnType<typeof loadConfig>);
    withEnv(GUARDED_ENV, () => {
      const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'executor', stateRoot: '/s' });
      expect(args.slice(-4)).toEqual(['--allowedTools', 'Bash(omc team api:*)', 'Bash(npm test:*)', 'Bash(npx vitest:*)']);
    });
  });

  it('codex: replaces the bypass with workspace-write and never asks for approval', () => {
    withEnv(GUARDED_ENV, () => {
      expect(
        buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'executor', stateRoot: '/s' }),
      ).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s']);
    });
  });

  it('codex: omits --add-dir when there is no state root', () => {
    withEnv(GUARDED_ENV, () => {
      expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'executor' })).toEqual([
        '-s',
        'workspace-write',
        '-a',
        'never',
      ]);
    });
  });

  it('codex: drops the bypass flag a caller passes in extraFlags', () => {
    withEnv(GUARDED_ENV, () => {
      const args = buildLaunchArgs('codex', {
        teamName: 't',
        workerName: 'w',
        cwd: '/tmp',
        role: 'executor',
        stateRoot: '/s',
        extraFlags: ['--dangerously-bypass-approvals-and-sandbox'],
      });
      expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    });
  });

  it('leaves the providers without a profile on the bypass', () => {
    withEnv(GUARDED_ENV, () => {
      expect(buildLaunchArgs('gemini', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'executor' })).toEqual([
        '--approval-mode',
        'yolo',
      ]);
    });
  });
});
