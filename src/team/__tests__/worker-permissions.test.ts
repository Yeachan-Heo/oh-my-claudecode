import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readOnlyAgentRoles, resolveWorkerPermission } from '../worker-permissions.js';
import { buildLaunchArgs, getContract } from '../model-contract.js';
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

describe('read profile for roles without Write and Edit', () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockReturnValue({ team: {} } as unknown as ReturnType<typeof loadConfig>);
  });
  afterEach(() => {
    vi.mocked(loadConfig).mockReset();
  });

  it('lists the read-only roles counted from the agent frontmatter', () => {
    expect([...readOnlyAgentRoles()].sort()).toEqual([
      'analyst',
      'architect',
      'code-reviewer',
      'critic',
      'document-specialist',
      'explore',
      'security-reviewer',
    ]);
  });

  it('claude architect: dontAsk with Read, Grep, Glob and team api, and no Edit', () => {
    withEnv(GUARDED_ENV, () => {
      expect(
        buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'architect', stateRoot: '/s' }),
      ).toEqual([
        '--permission-mode',
        'dontAsk',
        '--allowedTools',
        'Read',
        'Grep',
        'Glob',
        'Bash(omc team api:*)',
        '--add-dir',
        '/s',
      ]);
    });
  });

  it('claude critic with a verdict file may edit that file only', () => {
    withEnv(GUARDED_ENV, () => {
      const args = buildLaunchArgs('claude', {
        teamName: 't',
        workerName: 'w',
        cwd: '/tmp',
        role: 'critic',
        stateRoot: '/s',
        output_file: '/s/out/w.json',
      });
      expect(args).toContain('dontAsk');
      expect(args.filter((arg) => arg.startsWith('Edit'))).toEqual(['Edit(//s/out/w.json)']);
    });
  });

  it('claude planner and test-engineer, which may write, keep the guarded profile', () => {
    withEnv(GUARDED_ENV, () => {
      for (const role of ['planner', 'test-engineer']) {
        const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', role, stateRoot: '/s' });
        expect(args.slice(0, 2), role).toEqual(['--permission-mode', 'acceptEdits']);
      }
    });
  });

  it('claude read role without omc on the PATH falls back to the guarded profile', () => {
    const permission = resolveWorkerPermission({
      agentType: 'claude',
      role: 'architect',
      env: { OMC_TEAM_WORKER_PERMISSIONS: 'guarded', CLAUDE_PLUGIN_ROOT: '/plugin' },
      cwd: '/tmp',
      stateRoot: '/s',
      omcAvailable: false,
    });
    expect(permission.flags.slice(0, 2)).toEqual(['--permission-mode', 'acceptEdits']);
    expect(permission.flags).toContain('Bash(node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api:*)');
  });

  it('codex read role keeps workspace-write with approval never asked', () => {
    withEnv(GUARDED_ENV, () => {
      expect(
        buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'architect', stateRoot: '/s' }),
      ).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s']);
    });
  });
});

describe('probe profile', () => {
  const DENY_SETTINGS = '{"permissions":{"denyInsteadOfPrompting":true}}';
  let root: string;
  let cwd: string;
  let stateRoot: string;
  let evidence: { claudeConfigDir: string; managedRoot: string; claudeJsonPath: string };
  let env: Record<string, string>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'worker-permissions-probe-'));
    cwd = join(root, 'repo');
    stateRoot = join(root, 'state');
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    mkdirSync(join(root, 'config'), { recursive: true });
    mkdirSync(join(root, 'managed'), { recursive: true });
    mkdirSync(join(root, 'codex'), { recursive: true });
    evidence = {
      claudeConfigDir: join(root, 'config'),
      managedRoot: join(root, 'managed'),
      claudeJsonPath: join(root, 'claude.json'),
    };
    env = { OMC_TEAM_WORKER_PERMISSIONS: 'probe', CLAUDE_PLUGIN_ROOT: '', CODEX_HOME: join(root, 'codex') };
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function probeClaude() {
    return resolveWorkerPermission({ agentType: 'claude', role: 'executor', env, cwd, stateRoot, evidence });
  }

  it('claude: a project permission setting keeps the host mode with denied prompts only', () => {
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"permissions":{"defaultMode":"acceptEdits"}}');
    const permission = probeClaude();
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual(['--settings', DENY_SETTINGS]);
    expect(getContract('claude').buildLaunchArgs(undefined, undefined, [], permission)).toEqual([
      '--settings',
      DENY_SETTINGS,
    ]);
  });

  it('claude: a managed permission setting counts as a configured policy', () => {
    writeFileSync(join(root, 'managed', 'managed-settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}');
    expect(probeClaude().flags).toEqual(['--settings', DENY_SETTINGS]);
  });

  it('claude: no permission setting anywhere keeps the provider bypass', () => {
    const permission = probeClaude();
    expect(permission.mode).toBe('bypass');
    expect(getContract('claude').buildLaunchArgs(undefined, undefined, [], permission)).toContain(
      '--dangerously-skip-permissions',
    );
  });

  it('claude: an unparseable settings file gives no bypass and one log line without its content', () => {
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{invalid');
    const permission = probeClaude();
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual([]);
    const lines = readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('claude');
    expect(lines[0]).not.toContain('invalid');
  });

  it('codex: a configured approval policy keeps the host mode without a bypass flag', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'model = "gpt-5"\napproval_policy = "on-request"\n');
    const permission = resolveWorkerPermission({ agentType: 'codex', role: 'executor', env, cwd, stateRoot, evidence });
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual([]);
  });

  it('codex: no configuration keeps the provider bypass', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'model = "gpt-5"\n[profiles.review]\napproval_policy = "never"\n');
    const permission = resolveWorkerPermission({ agentType: 'codex', role: 'executor', env, cwd, stateRoot, evidence });
    expect(permission.mode).toBe('bypass');
  });

  it('codex: a config line outside the key form gives no bypass and a log line', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'this is not toml\n');
    const permission = resolveWorkerPermission({ agentType: 'codex', role: 'executor', env, cwd, stateRoot, evidence });
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual([]);
    expect(readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8')).toContain('codex');
  });
});

describe('profile name of the resolved permission', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'worker-profile-name-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is bypass when the switch is unset, and guarded for a role that may write under the guarded switch', () => {
    expect(resolveWorkerPermission({ agentType: 'claude', role: 'executor', env: {}, cwd: '/tmp' }).profile).toBe('bypass');
    expect(
      resolveWorkerPermission({
        agentType: 'claude',
        role: 'executor',
        env: { OMC_TEAM_WORKER_PERMISSIONS: 'guarded', CLAUDE_PLUGIN_ROOT: '' },
        cwd: '/tmp',
      }).profile,
    ).toBe('guarded');
  });

  it('is read for a read-only role when omc is on the PATH under the guarded switch', () => {
    expect(
      resolveWorkerPermission({
        agentType: 'claude',
        role: 'architect',
        env: { OMC_TEAM_WORKER_PERMISSIONS: 'guarded' },
        cwd: '/tmp',
        omcAvailable: true,
      }).profile,
    ).toBe('read');
  });

  it('is guarded for a codex worker under the guarded switch', () => {
    expect(
      resolveWorkerPermission({
        agentType: 'codex',
        role: 'executor',
        env: { OMC_TEAM_WORKER_PERMISSIONS: 'guarded' },
        cwd: '/tmp',
      }).profile,
    ).toBe('guarded');
  });

  it('is probe with the host mode kept when the settings are unreadable, and bypass when no policy is configured', () => {
    const evidence = {
      claudeConfigDir: join(root, 'config'),
      managedRoot: join(root, 'managed'),
      claudeJsonPath: join(root, 'claude.json'),
    };
    const unreadableCwd = join(root, 'unreadable');
    mkdirSync(join(unreadableCwd, '.claude'), { recursive: true });
    writeFileSync(join(unreadableCwd, '.claude', 'settings.json'), '{invalid');
    const unreadable = resolveWorkerPermission({
      agentType: 'claude',
      role: 'executor',
      env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe' },
      cwd: unreadableCwd,
      evidence,
    });
    expect(unreadable.profile).toBe('probe');
    expect(unreadable.mode).toBe('native');

    const cleanCwd = join(root, 'clean');
    mkdirSync(cleanCwd, { recursive: true });
    expect(
      resolveWorkerPermission({
        agentType: 'claude',
        role: 'executor',
        env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe' },
        cwd: cleanCwd,
        evidence,
      }).profile,
    ).toBe('bypass');
  });

  it('is probe when the host has a configured permission policy', () => {
    const cwd = join(root, 'repo');
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"permissions":{"defaultMode":"acceptEdits"}}');
    const evidence = {
      claudeConfigDir: join(root, 'config'),
      managedRoot: join(root, 'managed'),
      claudeJsonPath: join(root, 'claude.json'),
    };
    expect(
      resolveWorkerPermission({
        agentType: 'claude',
        role: 'executor',
        env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe' },
        cwd,
        evidence,
      }).profile,
    ).toBe('probe');
  });
});
