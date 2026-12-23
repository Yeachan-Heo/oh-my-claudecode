import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginConfig } from '../../../shared/types.js';
import { BUILTIN_AGENT_TYPES, setCustomProviderNames } from '../../../team/providers.js';

const mocks = vi.hoisted(() => ({ loadConfig: vi.fn(), probeTeamCli: vi.fn(), probeCli: vi.fn() }));

vi.mock('../../../config/loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/loader.js')>()),
  loadConfig: mocks.loadConfig,
}));

// The resolver refuses binaries under /tmp, where the fake CLIs live, so the probe is replaced here. The claude login check still
// spawns the fake claude, and the codex and cursor checks still read the real files and variables.
vi.mock('../../../team/cli-detection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../team/cli-detection.js')>()),
  probeTeamCli: mocks.probeTeamCli,
  probeCli: mocks.probeCli,
}));

import { validateTeamConfig } from '../../../config/loader.js';
import { doctorProvidersCommand } from '../doctor-providers.js';

type Row = { provider: string; kind: string; status: string; auth: string; gateway?: string };
type Report = { providers: Row[]; fixes: string[] };

// Fake provider CLI: a POSIX shell script on PATH, so the real probe runs against it.
function fakeCli(bin: string, name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
}

const savedEnv = { ...process.env };
const isWindows = process.platform === 'win32';

describe.skipIf(isWindows)('omc doctor providers', () => {
  let dir: string;
  let logs: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-doctor-providers-'));
    const bin = join(dir, 'bin');
    const home = join(dir, 'home');
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'auth.json'), '{}', 'utf8');
    fakeCli(
      bin,
      'claude',
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo \'{"authMethod":"claude.ai","loginExpiresAt":"2020-01-01T00:00:00Z"}\'; exit 0; fi\necho "claude 2.1.0"',
    );
    fakeCli(bin, 'codex', 'echo "codex-cli 0.3.0"');
    const claudeBin = join(bin, 'claude');
    const codexBin = join(bin, 'codex');
    mocks.probeTeamCli.mockImplementation((provider: string) => {
      if (provider === 'claude') return { found: true, path: claudeBin, version: 'claude 2.1.0' };
      if (provider === 'codex') return { found: true, path: codexBin, version: 'codex-cli 0.3.0' };
      return { found: false, error: 'not installed in this test' };
    });
    mocks.probeCli.mockReturnValue({ found: false, error: 'not installed in this test' });
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('OMC_') || key === 'OPENAI_API_KEY' || key === 'CURSOR_API_KEY') delete process.env[key];
    }
    process.env.HOME = home;
    process.env.OPENAI_API_KEY = 'sk-test-123';
    process.env.OMC_PROVIDER_PROFILES_FILE = join(dir, 'missing-providers.jsonc');
    mocks.loadConfig.mockReturnValue({ team: { roleRouting: {}, providerMinVersions: { codex: '0.5.0' } } });
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    rmSync(dir, { recursive: true, force: true });
  });

  it('marks claude expired and codex below the floor, and puts the login fix first', async () => {
    const code = await doctorProvidersCommand({ json: true });
    const report = JSON.parse(logs.join('\n')) as Report;

    expect(code).toBe(0);
    expect(report.providers.find((p) => p.provider === 'claude')).toMatchObject({ kind: 'cli', auth: 'expired' });
    expect(report.providers.find((p) => p.provider === 'codex')).toMatchObject({ kind: 'cli', auth: 'oauth', status: 'below_floor' });
    expect(report.fixes[0]).toMatch(/^claude auth login/);
    expect(logs.join('\n')).not.toContain('sk-test-123');
  });

  it('prints one header line and one row per provider in text mode', async () => {
    const code = await doctorProvidersCommand({ json: false });
    const text = logs.join('\n');

    expect(code).toBe(0);
    expect(text.split('\n').filter((line) => /^Provider\s+Status\s+Auth\s+Model\s+Cost\s+Version/.test(line))).toHaveLength(1);
    expect(text).toMatch(/^claude\s/m);
    expect(text).toMatch(/^codex\s/m);
    expect(text).not.toContain('sk-test-123');
  });

  it('lists a profile by its key source and gateway state, and never prints the key', async () => {
    const file = join(dir, 'providers.jsonc');
    writeFileSync(
      file,
      JSON.stringify({ defaultProfile: 'acme', profiles: { acme: { baseUrl: 'https://api.example.com/v1', apiKey: { env: 'ACME_KEY' } } } }),
      'utf8',
    );
    process.env.OMC_PROVIDER_PROFILES_FILE = file;
    process.env.ACME_KEY = 'sk-acme-999';

    const code = await doctorProvidersCommand({ json: true });
    const report = JSON.parse(logs.join('\n')) as Report;

    expect(code).toBe(0);
    expect(report.providers.find((p) => p.provider === 'acme')).toMatchObject({ kind: 'profile', auth: 'env', gateway: 'stopped' });
    expect(logs.join('\n')).not.toContain('sk-acme-999');
  });

  it('keeps the provider list of the loader, the CLI rows and the config check equal', async () => {
    for (const provider of BUILTIN_AGENT_TYPES) {
      expect(() => validateTeamConfig({ team: { roleRouting: { planner: { provider } } } } as PluginConfig)).not.toThrow();
    }
    expect(() =>
      validateTeamConfig({ team: { roleRouting: { planner: { provider: 'copilot' } } } } as unknown as PluginConfig),
    ).toThrow(/invalid value "copilot"/);

    await doctorProvidersCommand({ json: true });
    const report = JSON.parse(logs.join('\n')) as Report;
    const cliRows = report.providers.filter((p) => p.kind === 'cli').map((p) => p.provider).sort();
    expect(cliRows).toEqual([...BUILTIN_AGENT_TYPES, 'muse'].sort());
  });

  it('lists a custom team provider by its configured binary, and muse, as CLI rows', async () => {
    mocks.loadConfig.mockReturnValue({ team: { roleRouting: {}, customProviders: { acme: { binary: 'acme-cli' } } } });
    setCustomProviderNames(['acme']);
    mocks.probeCli.mockImplementation((binary: string) =>
      binary === 'acme-cli'
        ? { found: true, path: '/opt/acme/acme-cli', version: 'acme 1.2.0' }
        : { found: false, error: 'not installed in this test' },
    );
    try {
      const code = await doctorProvidersCommand({ json: true });
      const report = JSON.parse(logs.join('\n')) as Report;

      expect(code).toBe(0);
      expect(mocks.probeCli).toHaveBeenCalledWith('acme-cli');
      expect(report.providers.find((p) => p.provider === 'acme')).toMatchObject({ kind: 'cli', status: 'ok' });
      expect(report.providers.find((p) => p.provider === 'muse')).toMatchObject({ kind: 'cli', status: 'missing' });
    } finally {
      setCustomProviderNames([]);
    }
  });

  it('rejects a version floor that is not x.y.z and a billing value other than included or paid', () => {
    expect(() =>
      validateTeamConfig({ team: { roleRouting: {}, providerMinVersions: { codex: 'latest' } } } as unknown as PluginConfig),
    ).toThrow(/team\.providerMinVersions\.codex/);
    expect(() =>
      validateTeamConfig({ team: { roleRouting: {}, providerBilling: { codex: 'free' } } } as unknown as PluginConfig),
    ).toThrow(/team\.providerBilling\.codex/);
  });
});
