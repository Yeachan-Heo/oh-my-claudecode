import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readOnlyAgentRoles, resolveWorkerPermission } from '../worker-permissions.js';
import { buildLaunchArgs, buildValidatedWorkerLaunchDescriptor, getContract } from '../model-contract.js';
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

  it('reads the switch in any letter case', () => {
    const permission = resolveWorkerPermission({
      agentType: 'claude',
      role: 'executor',
      env: { OMC_TEAM_WORKER_PERMISSIONS: 'Guarded', CLAUDE_PLUGIN_ROOT: '' },
      cwd: '/tmp',
    });
    expect(permission.mode).toBe('profile');
  });
});

const GUARDED_ENV: Record<string, string | undefined> = {
  OMC_TEAM_WORKER_PERMISSIONS: 'guarded',
  // An empty plugin root makes resolveOmcCliPrefix return the `omc` binary, so the rules are deterministic.
  CLAUDE_PLUGIN_ROOT: '',
  ANTHROPIC_API_KEY: undefined,
};

/** The account home of a team role that names a CLI account: the worker starts Codex with this CODEX_HOME. */
function accountCliHome(dir: string) {
  return { account: 'codex-2', variable: 'CODEX_HOME' as const, dir };
}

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

  it('claude: drops the permission mode and the widening forms a caller passes, and keeps other flags', () => {
    withEnv(GUARDED_ENV, () => {
      const args = buildLaunchArgs('claude', {
        teamName: 't',
        workerName: 'w',
        cwd: '/tmp',
        role: 'executor',
        stateRoot: '/s',
        extraFlags: [
          '--permission-mode',
          'bypassPermissions',
          '--permission-mode=bypassPermissions',
          '--allow-dangerously-skip-permissions',
          '--disallowedTools',
          'Bash(rm:*)',
        ],
      });
      expect(args.filter((arg) => arg === '--permission-mode')).toEqual(['--permission-mode']);
      expect(args).not.toContain('bypassPermissions');
      expect(args).not.toContain('--permission-mode=bypassPermissions');
      expect(args).not.toContain('--allow-dangerously-skip-permissions');
      expect(args.slice(-2)).toEqual(['--disallowedTools', 'Bash(rm:*)']);
    });
  });

  it('codex: drops the sandbox, approval and full-auto forms a caller passes', () => {
    withEnv(GUARDED_ENV, () => {
      const args = buildLaunchArgs('codex', {
        teamName: 't',
        workerName: 'w',
        cwd: '/tmp',
        role: 'executor',
        stateRoot: '/s',
        extraFlags: ['-s', 'danger-full-access', '--sandbox=danger-full-access', '--full-auto', '-a', 'on-request'],
      });
      expect(args).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s']);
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
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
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

  // The Codex home and the cwd are temporary directories of the test: a shared /tmp/.codex/config.toml or the
  // real ~/.codex would add MCP servers that the expectations do not name.
  it('codex read role keeps workspace-write with approval never asked and the restricted surface', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'worker-permissions-empty-codex-'));
    try {
      withEnv(GUARDED_ENV, () => {
        expect(
          buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: codexHome, cliHome: accountCliHome(codexHome), role: 'architect', stateRoot: '/s' }),
        ).toEqual([
          '-s', 'workspace-write', '-a', 'never', '--add-dir', '/s',
          '-c', 'web_search="disabled"', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
        ]);
      });
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('codex read role switches off the MCP servers of the Codex config', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'worker-permissions-codex-home-'));
    try {
      writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.github]\ncommand = "npx"\n');
      withEnv(GUARDED_ENV, () => {
        expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: codexHome, cliHome: accountCliHome(codexHome), role: 'critic' })).toEqual([
          '-s', 'workspace-write', '-a', 'never',
          '-c', 'mcp_servers.github.enabled=false',
          '-c', 'web_search="disabled"', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
        ]);
      });
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('codex read role keeps its profile when the Codex config cannot be read', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'worker-permissions-unreadable-'));
    try {
      mkdirSync(join(codexHome, 'config.toml'));
      withEnv(GUARDED_ENV, () => {
        expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: codexHome, cliHome: accountCliHome(codexHome), role: 'critic' })).toEqual([
          '-s', 'workspace-write', '-a', 'never',
          '-c', 'web_search="disabled"', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
        ]);
      });
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('codex read role switches off the MCP servers of the account home, not of the leader CODEX_HOME', () => {
    const leaderHome = mkdtempSync(join(tmpdir(), 'worker-permissions-leader-home-'));
    const accountHome = mkdtempSync(join(tmpdir(), 'worker-permissions-account-home-'));
    try {
      writeFileSync(join(leaderHome, 'config.toml'), '[mcp_servers.leader]\ncommand = "x"\n');
      writeFileSync(join(accountHome, 'config.toml'), '[mcp_servers.account]\ncommand = "y"\n');
      const restrict = ['-c', 'web_search="disabled"', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false'];
      withEnv({ ...GUARDED_ENV, CODEX_HOME: leaderHome }, () => {
        const cliHome = { account: 'codex-2', variable: 'CODEX_HOME' as const, dir: accountHome };
        expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: accountHome, role: 'critic', cliHome })).toEqual([
          '-s', 'workspace-write', '-a', 'never', '-c', 'mcp_servers.account.enabled=false', ...restrict,
        ]);
      });
    } finally {
      rmSync(leaderHome, { recursive: true, force: true });
      rmSync(accountHome, { recursive: true, force: true });
    }
  });

  it('codex read role without an account reads the default Codex home, not the leader CODEX_HOME', () => {
    const home = mkdtempSync(join(tmpdir(), 'worker-permissions-default-home-'));
    const leaderHome = mkdtempSync(join(tmpdir(), 'worker-permissions-leader-only-home-'));
    try {
      mkdirSync(join(home, '.codex'));
      writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.default]\ncommand = "d"\n');
      writeFileSync(join(leaderHome, 'config.toml'), '[mcp_servers.leader]\ncommand = "x"\n');
      withEnv({ ...GUARDED_ENV, CODEX_HOME: leaderHome, HOME: home, USERPROFILE: home }, () => {
        expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: leaderHome, role: 'critic' })).toEqual([
          '-s', 'workspace-write', '-a', 'never',
          '-c', 'mcp_servers.default.enabled=false',
          '-c', 'web_search="disabled"', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
        ]);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(leaderHome, { recursive: true, force: true });
    }
  });

  it('codex read role logs each Codex server that the restriction cannot switch off', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'worker-permissions-skipped-home-'));
    const stateRoot = mkdtempSync(join(tmpdir(), 'worker-permissions-skipped-state-'));
    try {
      writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers."a.b"]\ncommand = "x"\n[mcp_servers.omc]\ncommand = "omc"\n');
      withEnv(GUARDED_ENV, () => {
        buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: codexHome, cliHome: accountCliHome(codexHome), role: 'critic', stateRoot });
      });
      expect(readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8')).toContain(
        'server "a.b" is not switched off (name outside letters, digits, _ and -)',
      );
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('codex read role logs an unreadable Codex config that the restriction skips', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'worker-permissions-unreadable-log-home-'));
    const stateRoot = mkdtempSync(join(tmpdir(), 'worker-permissions-unreadable-log-state-'));
    try {
      mkdirSync(join(codexHome, 'config.toml'));
      withEnv(GUARDED_ENV, () => {
        buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: codexHome, cliHome: accountCliHome(codexHome), role: 'critic', stateRoot });
      });
      expect(readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8')).toContain('codex home config unreadable (EISDIR)');
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('codex read role without an account switches no server off by name, and keeps web search and subagents off, when the passthrough names CODEX_HOME', () => {
    const leaderHome = mkdtempSync(join(tmpdir(), 'worker-permissions-passthrough-leader-'));
    const home = mkdtempSync(join(tmpdir(), 'worker-permissions-passthrough-default-'));
    const stateRoot = mkdtempSync(join(tmpdir(), 'worker-permissions-passthrough-state-'));
    try {
      writeFileSync(join(leaderHome, 'config.toml'), '[mcp_servers.leader]\ncommand = "x"\n');
      mkdirSync(join(home, '.codex'));
      writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.default]\ncommand = "d"\n');
      withEnv({ ...GUARDED_ENV, CODEX_HOME: leaderHome, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'OMC_X, CODEX_HOME', HOME: home, USERPROFILE: home }, () => {
        expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: leaderHome, role: 'critic', stateRoot })).toEqual([
          '-s', 'workspace-write', '-a', 'never', '--add-dir', stateRoot,
          '-c', 'web_search="disabled"', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
        ]);
      });
      expect(readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8')).toContain(
        'read role MCP servers stay on: OMC_TEAM_WORKER_ENV_PASSTHROUGH names CODEX_HOME and the role has no account',
      );
    } finally {
      rmSync(leaderHome, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('OMC_RESTRICTED_SURFACE=0 keeps the read profiles without the restricted surface', () => {
    withEnv({ ...GUARDED_ENV, OMC_RESTRICTED_SURFACE: '0' }, () => {
      expect(
        buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'architect', stateRoot: '/s' }),
      ).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s']);
      expect(
        buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'architect', stateRoot: '/s' }),
      ).not.toContain('--strict-mcp-config');
    });
  });

  it('claude read role on win32 passes the empty configuration as a file in the state root', () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'worker-permissions-win32-'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      withEnv(GUARDED_ENV, () => {
        const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'architect', stateRoot });
        const file = args[args.indexOf('--mcp-config') + 1];
        expect(file).toBe(join(stateRoot, 'claude-empty-mcp.json'));
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ mcpServers: {} });
        expect(args).not.toContain('{"mcpServers":{}}');
      });
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('codex read role with OMC_RESTRICTED_SURFACE=1 fails with a readable message when the Codex config cannot be read', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'worker-permissions-explicit-'));
    try {
      mkdirSync(join(codexHome, 'config.toml'));
      withEnv({ ...GUARDED_ENV, OMC_RESTRICTED_SURFACE: '1' }, () => {
        expect(() => buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: codexHome, cliHome: accountCliHome(codexHome), role: 'critic' })).toThrow(
          /^codex home config unreadable \(EISDIR\): OMC_RESTRICTED_SURFACE=1 needs it readable$/,
        );
      });
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });
});

describe('probe profile: the Codex home the worker starts with', () => {
  const POLICY = 'approval_policy = "on-request"\n';
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'worker-permissions-probe-home-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads the policy of the account home of a codex role, not the leader CODEX_HOME', () => {
    const leaderHome = join(root, 'leader');
    const accountHome = join(root, 'account');
    mkdirSync(leaderHome);
    mkdirSync(accountHome);
    writeFileSync(join(accountHome, 'config.toml'), POLICY);
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'critic',
      cwd: accountHome,
      stateRoot: join(root, 'state'),
      cliHome: accountCliHome(accountHome),
      env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe', CODEX_HOME: leaderHome },
    });
    expect(permission.mode).toBe('native');
  });

  it('reads the default Codex home of a codex role without an account, not the leader CODEX_HOME', () => {
    const leaderHome = join(root, 'leader');
    const home = join(root, 'home');
    mkdirSync(leaderHome);
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), POLICY);
    withEnv({ OMC_TEAM_WORKER_PERMISSIONS: 'probe', CODEX_HOME: leaderHome, HOME: home, USERPROFILE: home }, () => {
      const permission = resolveWorkerPermission({ agentType: 'codex', role: 'critic', cwd: home, stateRoot: join(root, 'state') });
      expect(permission.mode).toBe('native');
    });
  });

  it('does not read a policy of the leader CODEX_HOME for a codex role without an account', () => {
    const leaderHome = join(root, 'leader');
    const home = join(root, 'home');
    mkdirSync(leaderHome);
    mkdirSync(home);
    writeFileSync(join(leaderHome, 'config.toml'), POLICY);
    withEnv({ OMC_TEAM_WORKER_PERMISSIONS: 'probe', CODEX_HOME: leaderHome, HOME: home, USERPROFILE: home }, () => {
      const permission = resolveWorkerPermission({ agentType: 'codex', role: 'critic', cwd: home, stateRoot: join(root, 'state') });
      expect(permission.mode).toBe('bypass');
    });
  });

  it('gives no bypass and logs the reason when the passthrough names CODEX_HOME and the role has no account', () => {
    const leaderHome = join(root, 'leader');
    const home = join(root, 'home');
    const stateRoot = join(root, 'state');
    mkdirSync(leaderHome);
    mkdirSync(home);
    writeFileSync(join(leaderHome, 'config.toml'), POLICY);
    withEnv({ OMC_TEAM_WORKER_PERMISSIONS: 'probe', CODEX_HOME: leaderHome, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'OMC_X, CODEX_HOME', HOME: home, USERPROFILE: home }, () => {
      const permission = resolveWorkerPermission({ agentType: 'codex', role: 'critic', cwd: home, stateRoot });
      expect(permission.mode).toBe('native');
      expect(permission.flags).toEqual([]);
    });
    expect(readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8')).toContain(
      'codex OMC_TEAM_WORKER_ENV_PASSTHROUGH names CODEX_HOME and the role has no account',
    );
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

  /** The native Claude flags: denied prompts, the state root and the team API rule. The host mode stays. */
  function nativeClaudeFlags(): string[] {
    return ['--settings', DENY_SETTINGS, '--add-dir', stateRoot, '--allowedTools', 'Bash(omc team api:*)'];
  }

  it('claude: a project permission setting keeps the host mode with denied prompts and the team API rule', () => {
    writeFileSync(join(cwd, '.claude', 'settings.json'), '{"permissions":{"defaultMode":"acceptEdits"}}');
    const permission = probeClaude();
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual(nativeClaudeFlags());
    expect(getContract('claude').buildLaunchArgs(undefined, undefined, [], permission)).toEqual(nativeClaudeFlags());
  });

  it('claude: a managed permission setting counts as a configured policy', () => {
    writeFileSync(join(root, 'managed', 'managed-settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}');
    expect(probeClaude().flags).toEqual(nativeClaudeFlags());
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
    expect(permission.flags).toEqual(nativeClaudeFlags());
    const lines = readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('claude');
    expect(lines[0]).not.toContain('invalid');
  });

  it('codex: a configured approval policy keeps the host mode without a bypass flag', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'model = "gpt-5"\napproval_policy = "on-request"\n');
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env,
      cwd,
      stateRoot,
      evidence,
      cliHome: accountCliHome(join(root, 'codex')),
    });
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual([]);
  });

  it('codex: a top-level profile selects a table with a policy, so it counts as configured', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'profile = "review"\n[profiles.review]\napproval_policy = "never"\n');
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env,
      cwd,
      stateRoot,
      evidence,
      cliHome: accountCliHome(join(root, 'codex')),
    });
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual([]);
  });

  it('codex: no configuration keeps the provider bypass', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'model = "gpt-5"\n[profiles.review]\napproval_policy = "never"\n');
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env,
      cwd,
      stateRoot,
      evidence,
      cliHome: accountCliHome(join(root, 'codex')),
    });
    expect(permission.mode).toBe('bypass');
  });

  it('codex: a config line outside the key form gives no bypass and a log line', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'this is not toml\n');
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env,
      cwd,
      stateRoot,
      evidence,
      cliHome: accountCliHome(join(root, 'codex')),
    });
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual([]);
    expect(readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8')).toContain('codex');
  });

  it('codex: an array item that starts with [ is not read past, so the later approval key cannot be missed', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'notify = [\n  ["a"],\n]\napproval_policy = "never"\n');
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env,
      cwd,
      stateRoot,
      evidence,
      cliHome: accountCliHome(join(root, 'codex')),
    });
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual([]);
    expect(readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8')).toContain('codex');
  });
});

describe('appended prompt after a claude profile', () => {
  beforeEach(() => {
    vi.mocked(loadConfig).mockReturnValue({ team: {} } as unknown as ReturnType<typeof loadConfig>);
  });
  afterEach(() => {
    vi.mocked(loadConfig).mockReset();
  });

  it('guarded: the positional prompt follows -- so it is not read as an allowed tool', () => {
    withEnv(GUARDED_ENV, () => {
      const { args } = buildValidatedWorkerLaunchDescriptor(
        'claude',
        { teamName: 'team-a', workerName: 'w', cwd: '/tmp', role: 'executor', stateRoot: '/s', resolvedBinaryPath: '/usr/bin/claude' },
        ['PROMPT'],
      );
      expect(args.slice(-4)).toEqual(['--allowedTools', 'Bash(omc team api:*)', '--', 'PROMPT']);
    });
  });

  it('read profile: the positional prompt follows -- so it is not read as an --add-dir value', () => {
    withEnv(GUARDED_ENV, () => {
      const { args } = buildValidatedWorkerLaunchDescriptor(
        'claude',
        { teamName: 'team-a', workerName: 'w', cwd: '/tmp', role: 'architect', stateRoot: '/s', resolvedBinaryPath: '/usr/bin/claude' },
        ['PROMPT'],
      );
      expect(args.slice(-4)).toEqual(['--add-dir', '/s', '--', 'PROMPT']);
    });
  });

  it('bypass: without a profile the prompt stays the last argument and no -- is added', () => {
    withEnv({ OMC_TEAM_WORKER_PERMISSIONS: undefined }, () => {
      const { args } = buildValidatedWorkerLaunchDescriptor(
        'claude',
        { teamName: 'team-a', workerName: 'w', cwd: '/tmp', role: 'executor', stateRoot: '/s', resolvedBinaryPath: '/usr/bin/claude' },
        ['PROMPT'],
      );
      expect(args.slice(-1)).toEqual(['PROMPT']);
      expect(args).not.toContain('--');
    });
  });

  it('guarded: several workerAllow rules come before the -- that follows the last of them', () => {
    vi.mocked(loadConfig).mockReturnValue({
      team: { workerAllow: ['Bash(npm test:*)', 'Bash(git status:*)'] },
    } as unknown as ReturnType<typeof loadConfig>);
    withEnv(GUARDED_ENV, () => {
      const { args } = buildValidatedWorkerLaunchDescriptor(
        'claude',
        { teamName: 'team-a', workerName: 'w', cwd: '/tmp', role: 'executor', stateRoot: '/s', resolvedBinaryPath: '/usr/bin/claude' },
        ['PROMPT'],
      );
      expect(args.slice(-6)).toEqual([
        '--allowedTools',
        'Bash(omc team api:*)',
        'Bash(npm test:*)',
        'Bash(git status:*)',
        '--',
        'PROMPT',
      ]);
    });
  });

  it('guarded: a claude launch without an appended prompt has no --', () => {
    withEnv(GUARDED_ENV, () => {
      const { args } = buildValidatedWorkerLaunchDescriptor(
        'claude',
        { teamName: 'team-a', workerName: 'w', cwd: '/tmp', role: 'executor', stateRoot: '/s', resolvedBinaryPath: '/usr/bin/claude' },
      );
      expect(args.slice(-1)).toEqual(['Bash(omc team api:*)']);
      expect(args).not.toContain('--');
    });
  });

  it('guarded: a codex launch with an appended prompt ends with the prompt and has no --', () => {
    withEnv(GUARDED_ENV, () => {
      const { args } = buildValidatedWorkerLaunchDescriptor(
        'codex',
        { teamName: 'team-a', workerName: 'w', cwd: '/tmp', role: 'executor', stateRoot: '/s', resolvedBinaryPath: '/usr/bin/codex' },
        ['PROMPT'],
      );
      expect(args).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s', 'PROMPT']);
    });
  });

  it('bypass: a variadic option from extraFlags also ends its list before the prompt', () => {
    withEnv({ OMC_TEAM_WORKER_PERMISSIONS: undefined }, () => {
      const { args } = buildValidatedWorkerLaunchDescriptor(
        'claude',
        {
          teamName: 'team-a',
          workerName: 'w',
          cwd: '/tmp',
          role: 'executor',
          stateRoot: '/s',
          resolvedBinaryPath: '/usr/bin/claude',
          extraFlags: ['--mcp-config', 'a.json'],
        },
        ['PROMPT'],
      );
      expect(args.slice(-4)).toEqual(['--mcp-config', 'a.json', '--', 'PROMPT']);
    });
  });

  it('probe with a configured claude policy: the team API rule and then the prompt follow --', () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-permissions-native-'));
    try {
      mkdirSync(join(dir, '.claude'), { recursive: true });
      writeFileSync(join(dir, '.claude', 'settings.json'), '{"permissions":{"allow":["Bash(npm test:*)"]}}');
      withEnv({ OMC_TEAM_WORKER_PERMISSIONS: 'probe', CLAUDE_PLUGIN_ROOT: '' }, () => {
        const { args } = buildValidatedWorkerLaunchDescriptor(
          'claude',
          { teamName: 'team-a', workerName: 'w', cwd: dir, role: 'executor', stateRoot: '/s', resolvedBinaryPath: '/usr/bin/claude' },
          ['PROMPT'],
        );
        expect(args.slice(-6)).toEqual(['--add-dir', '/s', '--allowedTools', 'Bash(omc team api:*)', '--', 'PROMPT']);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
