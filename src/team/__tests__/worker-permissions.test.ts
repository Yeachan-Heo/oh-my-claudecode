import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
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
      ).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s', '-c', 'check_for_update_on_startup=false']);
    });
  });

  it('codex: omits --add-dir when there is no state root', () => {
    withEnv(GUARDED_ENV, () => {
      expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', role: 'executor' })).toEqual([
        '-s',
        'workspace-write',
        '-a',
        'never',
        '-c',
        'check_for_update_on_startup=false',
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
      expect(args).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s', '-c', 'check_for_update_on_startup=false']);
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
        'Edit(//s/workers/w/**)',
        '--disallowedTools',
        'Write',
        'NotebookEdit',
        'MultiEdit',
        'PowerShell',
        'Monitor',
        '--add-dir',
        '/s',
      ]);
    });
  });

  it('claude critic: edits only its own worker directory under the state root, never the verdict file', () => {
    withEnv(GUARDED_ENV, () => {
      const args = buildLaunchArgs('claude', {
        teamName: 't',
        workerName: 'w',
        cwd: '/tmp',
        role: 'critic',
        stateRoot: '/s',
      });
      expect(args).toContain('dontAsk');
      expect(args.filter((arg) => arg.startsWith('Edit'))).toEqual(['Edit(//s/workers/w/**)']);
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

  it('claude read role without omc on the PATH gets the read profile with the bridge team API rule', () => {
    const permission = resolveWorkerPermission({
      agentType: 'claude',
      role: 'architect',
      env: { OMC_TEAM_WORKER_PERMISSIONS: 'guarded', CLAUDE_PLUGIN_ROOT: '/plugin' },
      cwd: '/tmp',
      stateRoot: '/s',
      omcAvailable: false,
    });
    expect(permission.flags.slice(0, 2)).toEqual(['--permission-mode', 'dontAsk']);
    expect(permission.flags).toContain('Bash(node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs team api:*)');
    expect(permission.flags).not.toContain('acceptEdits');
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
          '-c', 'check_for_update_on_startup=false',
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
          '-c', 'check_for_update_on_startup=false',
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
          '-c', 'check_for_update_on_startup=false',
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
          '-s', 'workspace-write', '-a', 'never', '-c', 'mcp_servers.account.enabled=false', ...restrict, '-c', 'check_for_update_on_startup=false',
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
          '-c', 'check_for_update_on_startup=false',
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
          '-c', 'check_for_update_on_startup=false',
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
      ).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s', '-c', 'check_for_update_on_startup=false']);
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
      // A native codex launch carries only the state root, which the worker writes its protocol files to.
      expect(permission.flags).toEqual(['--add-dir', stateRoot]);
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
    // The probe state (permission-probe.log) lives under the root, so the root sits under the home directory.
    root = mkdtempSync(join(homedir(), 'worker-permissions-probe-'));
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

  /** The Codex probe of the worker's account: its CLI home is the codex dir that the tests write config.toml into. */
  function probeCodex() {
    return resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env,
      cwd,
      stateRoot,
      evidence,
      cliHome: { account: 'codex', variable: 'CODEX_HOME', dir: join(root, 'codex') },
    });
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
    const permission = probeCodex();
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual(['--add-dir', stateRoot]);
  });

  it('codex: a top-level profile selects a table with a policy, so it counts as configured', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'profile = "review"\n[profiles.review]\napproval_policy = "never"\n');
    const permission = probeCodex();
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual(['--add-dir', stateRoot]);
  });

  it('codex: no configuration keeps the provider bypass', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'model = "gpt-5"\n[profiles.review]\napproval_policy = "never"\n');
    const permission = probeCodex();
    expect(permission.mode).toBe('bypass');
  });

  it('codex: a config line outside the key form gives no bypass and a log line', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'this is not toml\n');
    const permission = probeCodex();
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual(['--add-dir', stateRoot]);
    expect(readFileSync(join(stateRoot, 'permission-probe.log'), 'utf8')).toContain('codex');
  });

  it('codex: an array item that starts with [ is not read past, so the later approval key cannot be missed', () => {
    writeFileSync(join(root, 'codex', 'config.toml'), 'notify = [\n  ["a"],\n]\napproval_policy = "never"\n');
    const permission = probeCodex();
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual(['--add-dir', stateRoot]);
    // Valid TOML with a top-level approval key: the probe reads it as configured and writes no log. A parser that took
    // the array item for a table header would return unreadable and log, so this assertion catches that regression.
    expect(existsSync(join(stateRoot, 'permission-probe.log'))).toBe(false);
  });
});

describe('codex probe reads the worker account and TOML keys', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  // A temporary CODEX_HOME under the home directory, so the state stays with the user.
  const codexHome = (toml: string): string => {
    const dir = mkdtempSync(join(homedir(), 'omc-probe-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'config.toml'), toml);
    return dir;
  };

  it('reads config.toml of the worker account, not the host CODEX_HOME', () => {
    const account = codexHome('approval_policy = "on-request"\n');
    const host = codexHome('model = "gpt"\n');
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe', CODEX_HOME: host },
      cwd: '/tmp',
      stateRoot: '/s',
      cliHome: { account: 'a', variable: 'CODEX_HOME', dir: account },
    });
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual(['--add-dir', '/s']);
  });

  /** Runs `run` with the home directory set to `home` (os.homedir() reads HOME, or USERPROFILE on Windows), then restores it. */
  function withHome<T>(home: string, run: () => T): T {
    const saved: Record<string, string | undefined> = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      return run();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('without an account reads ~/.codex, not the leader CODEX_HOME', () => {
    const fakeHome = mkdtempSync(join(homedir(), 'omc-probe-home-'));
    dirs.push(fakeHome);
    mkdirSync(join(fakeHome, '.codex'));
    writeFileSync(join(fakeHome, '.codex', 'config.toml'), 'approval_policy = "never"\n');
    const permission = withHome(fakeHome, () =>
      resolveWorkerPermission({
        agentType: 'codex',
        role: 'executor',
        env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe', CODEX_HOME: codexHome('model = "gpt"\n') },
        cwd: '/tmp',
      }),
    );
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual([]);
  });

  it('without an account and with OMC_TEAM_WORKER_ENV_PASSTHROUGH naming CODEX_HOME, the home is unknown: unreadable, one log line', () => {
    const host = codexHome('approval_policy = "never"\n');
    const state = mkdtempSync(join(homedir(), 'omc-probe-state-'));
    dirs.push(state);
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe', CODEX_HOME: host, OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'OMC_OTHER, CODEX_HOME' },
      cwd: '/tmp',
      stateRoot: state,
    });
    expect(permission.mode).toBe('native');
    expect(permission.flags).toEqual(['--add-dir', state]);
    expect(permission.reason).toContain('unreadable');
    const lines = readFileSync(join(state, 'permission-probe.log'), 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('codex');
    expect(lines[0]).toContain('OMC_TEAM_WORKER_ENV_PASSTHROUGH names CODEX_HOME');
  });

  it('an account names its home over a passthrough of CODEX_HOME', () => {
    const account = codexHome('sandbox_mode = "read-only"\n');
    const permission = resolveWorkerPermission({
      agentType: 'codex',
      role: 'executor',
      env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe', CODEX_HOME: codexHome('model = "gpt"\n'), OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'CODEX_HOME' },
      cwd: '/tmp',
      cliHome: { account: 'a', variable: 'CODEX_HOME', dir: account },
    });
    expect(permission.mode).toBe('native');
    expect(permission.reason).not.toContain('unreadable');
  });

  it('reads dotted, quoted and multi-line top-level keys as TOML', () => {
    const cases: [string, 'native' | 'bypass'][] = [
      ['a.b = 1\napproval_policy = "never"\n', 'native'],
      ['"x" = 1\nsandbox_mode = "read-only"\n', 'native'],
      ['list = [\n  "a",\n  "b",\n]\napproval_policy = "on-request"\n', 'native'],
      ['model = "gpt"\n', 'bypass'],
      ['a.b = 1\nmodel = "gpt"\n', 'bypass'],
      ['"x" = 1\nmodel = "gpt"\n', 'bypass'],
      ['list = [\n  "a",\n  "b",\n]\nmodel = "gpt"\n', 'bypass'],
    ];
    for (const [toml, mode] of cases) {
      const permission = resolveWorkerPermission({
        agentType: 'codex',
        env: { OMC_TEAM_WORKER_PERMISSIONS: 'probe' },
        cwd: '/tmp',
        cliHome: { account: 'a', variable: 'CODEX_HOME', dir: codexHome(toml) },
      });
      expect(permission.mode, toml).toBe(mode);
    }
  });
});

describe('real loadConfig on the worker permission path', () => {
  const dirs: string[] = [];
  let savedXdgConfigHome: string | undefined;
  let configHome = '';
  let project = '';

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('../../config/loader.js')>('../../config/loader.js');
    vi.mocked(loadConfig).mockImplementation(actual.loadConfig);
    savedXdgConfigHome = process.env.XDG_CONFIG_HOME;
    // The fixtures live under the home directory, as the other tests that need OMC state do.
    const base = mkdtempSync(join(homedir(), 'omc-worker-config-'));
    dirs.push(base);
    configHome = join(base, 'config');
    project = join(base, 'project');
    mkdirSync(project, { recursive: true });
    process.env.XDG_CONFIG_HOME = configHome;
  });
  afterEach(() => {
    vi.mocked(loadConfig).mockReset();
    if (savedXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdgConfigHome;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const writeUserTeamConfig = (team: unknown): void => {
    mkdirSync(join(configHome, 'claude-omc'), { recursive: true });
    writeFileSync(join(configHome, 'claude-omc', 'config.jsonc'), JSON.stringify({ team }));
  };
  const writeProjectConfig = (config: unknown): void => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify(config));
  };

  it('rejects team.workerAllow in the project file on the guarded path', () => {
    writeProjectConfig({ team: { workerAllow: ['Bash(npm test:*)'] } });
    withEnv(GUARDED_ENV, () => {
      expect(() =>
        resolveWorkerPermission({ agentType: 'claude', role: 'executor', cwd: project, stateRoot: '/s' }),
      ).toThrow(/project team\.workerAllow/);
    });
  });

  it('drops the user workerAllow rules that start with a dash', () => {
    writeUserTeamConfig({ workerAllow: ['-dangerously-skip-permissions', 'Bash(npm test:*)'] });
    withEnv(GUARDED_ENV, () => {
      const permission = resolveWorkerPermission({ agentType: 'claude', role: 'executor', cwd: project, stateRoot: '/s' });
      expect(permission.flags.slice(-2)).toEqual(['Bash(omc team api:*)', 'Bash(npm test:*)']);
      expect(permission.flags).not.toContain('-dangerously-skip-permissions');
    });
  });

  it('ignores the project roleRouting and ops.defaultAgentType under guarded and probe, and keeps them otherwise', () => {
    writeProjectConfig({
      team: { roleRouting: { executor: { provider: 'gemini' } }, ops: { defaultAgentType: 'gemini' } },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const value of ['guarded', 'probe']) {
        withEnv({ OMC_TEAM_WORKER_PERMISSIONS: value }, () => {
          const team = loadConfig(project).team;
          // The project entry is dropped; the default is the empty object from buildDefaultConfig (loader.ts team block).
          expect(team?.roleRouting, value).toEqual({});
          expect(team?.ops?.defaultAgentType, value).toBeUndefined();
        });
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('project team.roleRouting ignored'));
      withEnv({ OMC_TEAM_WORKER_PERMISSIONS: undefined }, () => {
        const team = loadConfig(project).team;
        expect(team?.roleRouting).toEqual({ executor: { provider: 'gemini' } });
        expect(team?.ops?.defaultAgentType).toBe('gemini');
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('drops the roleRouting of the active project model profile under guarded and probe, and keeps it otherwise', () => {
    writeProjectConfig({
      activeModelProfile: 'eco',
      modelProfiles: { eco: { team: { roleRouting: { executor: { provider: 'gemini' } } } } },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const value of ['guarded', 'probe']) {
        withEnv({ OMC_TEAM_WORKER_PERMISSIONS: value }, () => {
          // The profile overlay is applied after the project copy is dropped, so no provider comes from the project.
          expect(loadConfig(project).team?.roleRouting, value).toEqual({});
        });
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('project modelProfiles team.roleRouting ignored'));
      withEnv({ OMC_TEAM_WORKER_PERMISSIONS: undefined }, () => {
        expect(loadConfig(project).team?.roleRouting).toEqual({ executor: { provider: 'gemini' } });
      });
    } finally {
      warn.mockRestore();
    }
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
      expect(args).toEqual(['-s', 'workspace-write', '-a', 'never', '--add-dir', '/s', '-c', 'check_for_update_on_startup=false', 'PROMPT']);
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
