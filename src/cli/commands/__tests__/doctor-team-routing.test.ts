import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamRoleProvider } from '../../../shared/types.js';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  probeTeamCli: vi.fn(),
}));

vi.mock('../../../config/loader.js', () => ({
  loadConfig: mocks.loadConfig,
}));

vi.mock('../../../team/cli-detection.js', () => ({
  probeTeamCli: mocks.probeTeamCli,
}));

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { doctorTeamRoutingCommand, permissionPostureLines, readRoleLines } from '../doctor-team-routing.js';

type Probe = {
  found: boolean;
  path?: string;
  version?: string;
  error?: string;
};

function configWithProviders(providers: TeamRoleProvider[]) {
  return {
    team: {
      roleRouting: Object.fromEntries(
        providers.map((provider, index) => [`role-${index}`, { provider }]),
      ),
    },
  };
}

function output(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
}

const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
let tempHome: string | undefined;

/** Points HOME at a fresh temporary home and returns its `.codex` directory: the default Codex home of a worker without an account. */
function useDefaultCodexHome(): string {
  tempHome = mkdtempSync(join(tmpdir(), 'doctor-team-routing-home-'));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  const codexHome = join(tempHome, '.codex');
  mkdirSync(codexHome);
  return codexHome;
}

afterEach(() => {
  for (const key of ['HOME', 'USERPROFILE'] as const) {
    if (savedHome[key] === undefined) delete process.env[key];
    else process.env[key] = savedHome[key];
  }
  if (tempHome !== undefined) rmSync(tempHome, { recursive: true, force: true });
  tempHome = undefined;
});

describe('doctorTeamRoutingCommand', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.loadConfig.mockReset();
    mocks.probeTeamCli.mockReset();
    mocks.loadConfig.mockReturnValue(configWithProviders([]));
    mocks.probeTeamCli.mockReturnValue({ found: false, error: 'CLI resolver failed' });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('emits ordered JSON probes with resolved fields and only missing providers', async () => {
    mocks.loadConfig.mockReturnValue(configWithProviders(['codex', 'gemini', 'codex']));
    const probeResults: Record<string, Probe> = {
      claude: { found: true, path: '/opt/claude', version: 'claude 1.0.0' },
      codex: { found: true, path: '/opt/codex', version: 'codex 2.0.0' },
      gemini: { found: false, error: 'CLI resolver failed' },
    };
    mocks.probeTeamCli.mockImplementation((binary: string) => probeResults[binary]);

    const exitCode = await doctorTeamRoutingCommand({ json: true });
    const json = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      probes: Array<Probe & { provider: TeamRoleProvider; binary: string }>;
      missing: TeamRoleProvider[];
    };

    expect(exitCode).toBe(0);
    expect(json.probes.map((probe) => probe.provider)).toEqual(['claude', 'codex', 'gemini']);
    expect(json.probes.map((probe) => probe.binary)).toEqual(['claude', 'codex', 'gemini']);
    expect(json.probes[0]).toMatchObject({
      provider: 'claude',
      binary: 'claude',
      found: true,
      path: '/opt/claude',
      version: 'claude 1.0.0',
    });
    expect(json.probes[2]).toMatchObject({
      provider: 'gemini',
      binary: 'gemini',
      found: false,
      error: 'CLI resolver failed',
    });
    expect(json.missing).toEqual(['gemini']);
  });

  it('keeps the all-available human output concise', async () => {
    mocks.loadConfig.mockReturnValue(configWithProviders(['codex']));
    mocks.probeTeamCli.mockImplementation((binary: string) => ({
      found: true,
      path: `/opt/${binary}`,
      version: `${binary} 1.0.0`,
    }));

    const exitCode = await doctorTeamRoutingCommand({});
    const text = output(logSpy);

    expect(exitCode).toBe(0);
    expect(text).toContain('claude: /opt/claude (claude 1.0.0)');
    expect(text).toContain('codex: /opt/codex (codex 1.0.0)');
    expect(text).toContain('All configured providers are available.');
    expect(text).not.toContain('missing');
    expect(text).not.toContain('fallback');
  });

  it.each([true, false])('reports missing Grok when Claude availability is %s', async (claudeFound) => {
    mocks.loadConfig.mockReturnValue(configWithProviders(['grok']));
    mocks.probeTeamCli.mockImplementation((provider: TeamRoleProvider) => provider === 'claude' && claudeFound
      ? { found: true, path: '/opt/claude' }
      : { found: false, error: `CLI binary '${provider}' not found in PATH` });

    expect(await doctorTeamRoutingCommand({})).toBe(0);

    const text = output(logSpy);
    expect(text).toContain("grok: unavailable for /team workers — CLI binary 'grok' not found in PATH");
    expect(text).toContain('Team startup fails if a worker selects an unavailable provider');
    expect(text).toContain('team.roleRouting');
    expect(text).not.toMatch(/fall\s?back/i);
  });

  it('keeps executable names for external routes blocked by policy', async () => {
    mocks.loadConfig.mockReturnValue(configWithProviders(['cursor', 'antigravity']));
    mocks.probeTeamCli.mockReturnValue({ found: false, error: 'blocked by policy' });

    expect(await doctorTeamRoutingCommand({ json: true })).toBe(0);
    const { probes } = JSON.parse(String(logSpy.mock.calls[0]?.[0]));
    expect(probes.slice(1)).toEqual([
      { provider: 'cursor', binary: 'cursor-agent', found: false, error: 'blocked by policy' },
      { provider: 'antigravity', binary: 'agy', found: false, error: 'blocked by policy' },
    ]);
  });

  it('keeps resolved providers found when version enrichment fails or returns blank output', async () => {
    mocks.loadConfig.mockReturnValue(configWithProviders(['codex']));
    mocks.probeTeamCli.mockImplementation((binary: string) => binary === 'claude'
      ? { found: true, path: '/opt/claude', error: 'version probe returned no output' }
      : { found: true, path: '/opt/codex', error: 'version probe failed' });

    const exitCode = await doctorTeamRoutingCommand({ json: true });
    const json = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      probes: Array<Probe & { provider: TeamRoleProvider }>;
      missing: TeamRoleProvider[];
    };

    expect(exitCode).toBe(0);
    expect(json.missing).toEqual([]);
    expect(json.probes).toEqual([
      {
        provider: 'claude',
        binary: 'claude',
        found: true,
        path: '/opt/claude',
        error: 'version probe returned no output',
      },
      {
        provider: 'codex',
        binary: 'codex',
        found: true,
        path: '/opt/codex',
        error: 'version probe failed',
      },
    ]);

    logSpy.mockClear();
    await doctorTeamRoutingCommand({});
    const text = output(logSpy);
    expect(text).toContain('version unavailable');
    expect(text).not.toContain('undefined');
  });

  it('returns one when configuration loading fails', async () => {
    mocks.loadConfig.mockImplementation(() => {
      throw new Error('invalid config');
    });

    const exitCode = await doctorTeamRoutingCommand({ json: true });

    expect(exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith('[OMC] Failed to load config: invalid config');
    expect(mocks.probeTeamCli).not.toHaveBeenCalled();
  });
});

describe('team worker permission posture', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let savedSwitch: string | undefined;

  beforeEach(() => {
    mocks.loadConfig.mockReset();
    mocks.loadConfig.mockReturnValue(configWithProviders([]));
    mocks.probeTeamCli.mockReset();
    mocks.probeTeamCli.mockReturnValue({ found: true, path: '/opt/x', version: 'x 1.0.0' });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    savedSwitch = process.env.OMC_TEAM_WORKER_PERMISSIONS;
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    if (savedSwitch === undefined) delete process.env.OMC_TEAM_WORKER_PERMISSIONS;
    else process.env.OMC_TEAM_WORKER_PERMISSIONS = savedSwitch;
  });

  it('names the guarded providers and the providers that keep the bypass', () => {
    expect(permissionPostureLines('guarded', new Set(['claude', 'gemini', 'grok']))).toEqual([
      'permissions: guarded (claude, codex); bypass: gemini, grok',
      'claude guarded: acceptEdits, auto mode not probed',
    ]);
  });

  it('lists no bypass provider when the routing has only profile providers', () => {
    expect(permissionPostureLines('guarded', new Set(['claude', 'codex']))).toEqual([
      'permissions: guarded (claude, codex)',
      'claude guarded: acceptEdits, auto mode not probed',
    ]);
  });

  it('reports the bypass for every provider when the switch is unset', () => {
    expect(permissionPostureLines('bypass', new Set(['claude', 'gemini']))).toEqual([
      'permissions: bypass (all providers)',
    ]);
  });

  it('prints the posture line in the human output', async () => {
    mocks.loadConfig.mockReturnValue(configWithProviders(['gemini', 'grok']));
    process.env.OMC_TEAM_WORKER_PERMISSIONS = 'guarded';
    useDefaultCodexHome();

    expect(await doctorTeamRoutingCommand({})).toBe(0);
    expect(output(logSpy)).toContain('permissions: guarded (claude, codex); bypass: gemini, grok');
  });

  it('puts the posture in the JSON output without changing the probes', async () => {
    mocks.loadConfig.mockReturnValue(configWithProviders(['gemini', 'grok']));
    process.env.OMC_TEAM_WORKER_PERMISSIONS = 'guarded';
    useDefaultCodexHome();

    expect(await doctorTeamRoutingCommand({ json: true })).toBe(0);
    const json = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      probes: unknown[];
      permissions: { mode: string; lines: string[] };
    };
    expect(json.probes).toHaveLength(3);
    expect(json.permissions.mode).toBe('guarded');
    expect(json.permissions.lines).toContain('permissions: guarded (claude, codex); bypass: gemini, grok');
  });

  it('counts the Codex MCP servers that the read roles switch off', () => {
    const codexHome = useDefaultCodexHome();
    try {
      writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.github]\ncommand = "npx"\n[mcp_servers.omc]\ncommand = "omc"\n');
      expect(readRoleLines({}, '/nonexistent-repo')).toEqual([
        'read roles: mcp off (2 codex servers)',
      ]);
      expect(readRoleLines({ OMC_RESTRICTED_SURFACE: '0' }, '/nonexistent-repo')).toEqual([]);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('reports the Codex server names the read roles cannot switch off, and an unreadable Codex config', () => {
    const codexHome = useDefaultCodexHome();
    try {
      writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers."a.b"]\ncommand = "x"\n[mcp_servers.omc]\ncommand = "omc"\n');
      expect(readRoleLines({}, '/nonexistent-repo')).toEqual([
        'read roles: mcp off (1 codex servers)',
        'read roles: codex home config: server "a.b" is not switched off (name outside letters, digits, _ and -)',
      ]);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('counts the Codex servers of a read role with an account from that account home, and names the role', () => {
    useDefaultCodexHome();
    const accountHome = mkdtempSync(join(tmpdir(), 'doctor-team-routing-account-'));
    try {
      writeFileSync(join(accountHome, 'config.toml'), '[mcp_servers.acct]\ncommand = "a"\n');
      mocks.loadConfig.mockReturnValue({
        team: {
          accounts: [{ id: 'codex-2', key: { dir: accountHome } }],
          roleRouting: { 'code-reviewer': { provider: 'codex', account: 'codex-2' } },
        },
      });
      expect(readRoleLines({}, '/nonexistent-repo')).toEqual([
        'read roles: mcp off (0 codex servers)',
        'read roles code-reviewer (account codex-2): mcp off (1 codex servers)',
      ]);
    } finally {
      rmSync(accountHome, { recursive: true, force: true });
    }
  });

  it('reports that no Codex server is switched off when the passthrough names CODEX_HOME', () => {
    useDefaultCodexHome();
    expect(readRoleLines({ OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'CODEX_HOME' }, '/nonexistent-repo')).toEqual([
      'read roles: not switched off, the Codex home is unknown (OMC_TEAM_WORKER_ENV_PASSTHROUGH names CODEX_HOME and the role has no account)',
    ]);
  });

  it('reports an unreadable Codex config in the doctor line, and fails only when the switch is set to 1', () => {
    const codexHome = useDefaultCodexHome();
    try {
      mkdirSync(join(codexHome, 'config.toml'));
      expect(readRoleLines({}, '/nonexistent-repo')).toEqual([
        'read roles: mcp off (0 codex servers)',
        'read roles: codex home config unreadable (EISDIR)',
      ]);
      expect(readRoleLines({ OMC_RESTRICTED_SURFACE: '1' }, '/nonexistent-repo')).toEqual([
        expect.stringContaining('read roles: codex home config unreadable (EISDIR): OMC_RESTRICTED_SURFACE=1 needs it readable'),
      ]);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it.each(['bypass', 'probe', 'guarded'] as const)('prints the read role lines in text and JSON only under guarded (%s)', async (mode) => {
    const codexHome = useDefaultCodexHome();
    const savedRestricted = process.env.OMC_RESTRICTED_SURFACE;
    try {
      writeFileSync(join(codexHome, 'config.toml'), '[mcp_servers.github]\ncommand = "npx"\n');
      delete process.env.OMC_RESTRICTED_SURFACE;
      process.env.OMC_TEAM_WORKER_PERMISSIONS = mode;
      mocks.loadConfig.mockReturnValue(configWithProviders(['codex']));

      expect(await doctorTeamRoutingCommand({})).toBe(0);
      const text = output(logSpy);
      expect(text).toContain(`permissions: ${mode}`);
      if (mode === 'guarded') expect(text).toContain('read roles: mcp off (1 codex servers)');
      else expect(text).not.toContain('read roles');

      logSpy.mockClear();
      expect(await doctorTeamRoutingCommand({ json: true })).toBe(0);
      const json = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as { permissions: { lines: string[] } };
      if (mode === 'guarded') expect(json.permissions.lines).toContain('read roles: mcp off (1 codex servers)');
      else expect(json.permissions.lines.some((line) => line.startsWith('read roles'))).toBe(false);
    } finally {
      if (savedRestricted === undefined) delete process.env.OMC_RESTRICTED_SURFACE;
      else process.env.OMC_RESTRICTED_SURFACE = savedRestricted;
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('fails with exit code 1 on an unknown switch value', async () => {
    mocks.loadConfig.mockReturnValue(configWithProviders([]));
    process.env.OMC_TEAM_WORKER_PERMISSIONS = 'yolo';

    expect(await doctorTeamRoutingCommand({})).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('OMC_TEAM_WORKER_PERMISSIONS'));
  });
});
