import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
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

// spawnSync is a spy that calls the real function unless a test sets its implementation.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});

import { validateTeamConfig } from '../../../config/loader.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { doctorProvidersCommand } from '../doctor-providers.js';

type Row = { provider: string; kind: string; status: string; auth: string; gateway?: string; modelListed?: boolean | null };
type Report = { providers: Row[]; fixes: string[] };

// Fake provider CLI: a POSIX shell script on PATH, so the real probe runs against it.
function fakeCli(bin: string, name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, 'utf8');
  chmodSync(path, 0o755);
}

// Fake codex app-server: answers initialize, account/read and model/list (one model, gpt-5.5). STUB_MODE=silent never answers.
const APP_SERVER_STUB = `#!${process.execPath}
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf('\\n'); end >= 0; end = buffer.indexOf('\\n')) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (message.id === undefined || process.env.STUB_MODE === 'silent') continue;
    const result = message.method === 'account/read' ? { account: { type: 'apiKey' }, requiresOpenaiAuth: true }
      : message.method === 'model/list' ? { data: [{ id: 'gpt-5.5', model: 'gpt-5.5' }], nextCursor: null } : {};
    process.stdout.write(JSON.stringify({ id: message.id, result }) + '\\n');
  }
});
`;

const savedEnv = { ...process.env };
const isWindows = process.platform === 'win32';

describe.skipIf(isWindows)('omc doctor providers', () => {
  let dir: string;
  let logs: string[];

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-doctor-providers-')));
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

  it('reports cursor auth as unknown without CURSOR_API_KEY and offers no login fix', async () => {
    mocks.probeTeamCli.mockImplementation((provider: string) =>
      provider === 'cursor'
        ? { found: true, path: '/usr/local/bin/cursor-agent', version: 'cursor-agent 2026.1.0' }
        : { found: false, error: 'not installed in this test' },
    );

    const code = await doctorProvidersCommand({ json: true });
    const report = JSON.parse(logs.join('\n')) as Report;

    expect(code).toBe(0);
    expect(report.providers.find((p) => p.provider === 'cursor')).toMatchObject({ kind: 'cli', status: 'ok', auth: 'unknown' });
    expect(report.fixes.join('\n')).not.toContain('cursor-agent login');
  });

  it('keeps the jev row blocked, not missing, when OMC_SECURITY=strict withholds a key that is set', async () => {
    process.env.OMC_SECURITY = 'strict';
    process.env.TYPESAFE_API_KEY = 'tsk-test-SECRET-KEY-5c1e7d20';
    clearSecurityConfigCache();
    try {
      const code = await doctorProvidersCommand({ json: true });
      const output = logs.join('\n');
      const report = JSON.parse(output) as Report;

      expect(code).toBe(0);
      expect(report.providers.find((p) => p.provider === 'jev')).toMatchObject({ kind: 'jev', status: 'blocked', auth: 'key' });
      expect(output).not.toContain('SECRET-KEY');
    } finally {
      delete process.env.OMC_SECURITY;
      delete process.env.TYPESAFE_API_KEY;
      clearSecurityConfigCache();
    }
  });

  it('shows external providers as blocked under OMC_SECURITY=strict when their CLI is not found', async () => {
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    mocks.probeTeamCli.mockReturnValue({ found: false, error: 'blocked' });
    process.env.OMC_COPILOT_CLI = '1';
    try {
      const code = await doctorProvidersCommand({ json: true });
      const report = JSON.parse(logs.join('\n')) as Report;
      expect(code).toBe(0);
      expect(report.providers.find((p) => p.provider === 'codex')).toMatchObject({ kind: 'cli', status: 'blocked' });
      expect(report.providers.find((p) => p.provider === 'claude')).toMatchObject({ kind: 'cli', status: 'missing' });
      expect(report.providers.find((p) => p.provider === 'muse')).toMatchObject({ kind: 'cli', status: 'blocked' });
      expect(report.providers.find((p) => p.provider === 'copilot')).toMatchObject({ kind: 'copilot', status: 'blocked' });
      expect(report.fixes.join('\n')).not.toMatch(/codex|copilot/i);
    } finally {
      delete process.env.OMC_SECURITY;
      clearSecurityConfigCache();
    }
  });

  describe('the external LLM switch of the project root, from a subdirectory', () => {
    let root: string;
    let sub: string;

    beforeEach(() => {
      mkdirSync(join(dir, 'repo', 'src'), { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: join(dir, 'repo') });
      root = realpathSync.native(join(dir, 'repo'));
      sub = join(root, 'src');
      // The user configuration is empty, and no session variable names the project: only the project file of the root can set the switch.
      process.env.XDG_CONFIG_HOME = join(dir, 'config');
      delete process.env.CLAUDE_PROJECT_DIR;
      clearSecurityConfigCache();
      vi.spyOn(process, 'cwd').mockReturnValue(sub);
    });

    afterEach(() => {
      clearSecurityConfigCache();
    });

    function writeProjectConfig(content: string): void {
      mkdirSync(join(root, '.claude'), { recursive: true });
      writeFileSync(join(root, '.claude', 'omc.jsonc'), content, 'utf8');
    }

    it('marks the external CLI rows blocked when the project file of the root sets disableExternalLLM', async () => {
      writeProjectConfig(JSON.stringify({ security: { disableExternalLLM: true } }));

      const code = await doctorProvidersCommand({ json: true });
      const report = JSON.parse(logs.join('\n')) as Report;

      expect(code).toBe(0);
      expect(report.providers.find((p) => p.provider === 'codex')).toMatchObject({ kind: 'cli', status: 'blocked' });
      expect(report.providers.find((p) => p.provider === 'claude')).toMatchObject({ kind: 'cli', status: 'ok' });
    });

    it('names the project config file of the root that cannot be parsed', async () => {
      writeProjectConfig('{"security": { "disableExternalLLM": true ');
      const warnings: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
        warnings.push(args.map(String).join(' '));
      });

      expect(await doctorProvidersCommand({ json: true })).toBe(0);

      expect(warnings).toContain(`${join(root, '.claude', 'omc.jsonc')} cannot be read as JSON, so the security settings in it are not applied`);
    });
  });

  it('shows a profile that is not an object as unreadable instead of throwing', async () => {
    const file = join(dir, 'providers.jsonc');
    writeFileSync(file, JSON.stringify({ profiles: { broken: null } }), 'utf8');
    process.env.OMC_PROVIDER_PROFILES_FILE = file;

    const code = await doctorProvidersCommand({ json: true });
    const report = JSON.parse(logs.join('\n')) as Report;

    expect(code).toBe(0);
    expect(report.providers.find((p) => p.provider === 'broken')).toMatchObject({ kind: 'profile', status: 'missing', auth: 'unreadable' });
  });

  it('leaves the codex modelListed field null when the codex CLI gives no model list', async () => {
    process.env.OMC_CODEX_DISCOVERY = '1';
    const code = await doctorProvidersCommand({ json: true });
    const report = JSON.parse(logs.join('\n')) as Report;

    expect(code).toBe(0);
    expect(report.providers.find((p) => p.provider === 'codex')).toMatchObject({ kind: 'cli', modelListed: null });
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

  it('lists a custom team provider and muse as CLI rows', async () => {
    mocks.loadConfig.mockReturnValue({ team: { roleRouting: {}, customProviders: { acme: { binary: 'acme-cli' } } } });
    setCustomProviderNames(['acme']);
    mocks.probeTeamCli.mockImplementation((provider: string) =>
      provider === 'acme'
        ? { found: true, path: '/opt/acme/acme-cli', version: 'acme 1.2.0' }
        : { found: false, error: 'not installed in this test' },
    );
    try {
      const code = await doctorProvidersCommand({ json: true });
      const report = JSON.parse(logs.join('\n')) as Report;

      expect(code).toBe(0);
      expect(report.providers.find((p) => p.provider === 'acme')).toMatchObject({ kind: 'cli', status: 'ok' });
      expect(mocks.probeCli).toHaveBeenCalledWith('muse');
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

  describe('codex model list', () => {
    const codexConfig = (model: string) => ({
      team: { roleRouting: { planner: { provider: 'codex', model } }, providerMinVersions: { codex: '0.5.0' } },
    });
    const codexRow = (report: Report) => report.providers.find((p) => p.provider === 'codex');

    beforeEach(() => {
      writeFileSync(join(dir, 'bin', 'codex'), APP_SERVER_STUB, 'utf8');
      chmodSync(join(dir, 'bin', 'codex'), 0o755);
    });

    it('asks codex for its model list only when OMC_CODEX_DISCOVERY=1', async () => {
      mocks.loadConfig.mockReturnValue(codexConfig('gpt-5.5'));

      await doctorProvidersCommand({ json: true });
      expect(codexRow(JSON.parse(logs.join('\n')) as Report)).not.toHaveProperty('modelListed');

      logs = [];
      process.env.OMC_CODEX_DISCOVERY = '1';
      await doctorProvidersCommand({ json: true });
      expect(codexRow(JSON.parse(logs.join('\n')) as Report)).toMatchObject({ modelListed: true });
    });

    it('checks the routed codex model, in the row and in the text table', async () => {
      process.env.OMC_CODEX_DISCOVERY = '1';
      mocks.loadConfig.mockReturnValue(codexConfig('gpt-5.5'));

      await doctorProvidersCommand({ json: false });
      expect(logs.join('\n')).toMatch(/^codex\s.*gpt-5\.5 \(listed\)/m);
    });

    it('reports false for a routed codex model that the list does not name', async () => {
      process.env.OMC_CODEX_DISCOVERY = '1';
      mocks.loadConfig.mockReturnValue(codexConfig('gpt-6-preview'));

      const code = await doctorProvidersCommand({ json: true });
      expect(code).toBe(0);
      expect(codexRow(JSON.parse(logs.join('\n')) as Report)).toMatchObject({ modelListed: false });
    });

    it('resolves a tier name in the routed codex model to the codex default, as the worker does', async () => {
      process.env.OMC_CODEX_DISCOVERY = '1';
      mocks.loadConfig.mockReturnValue({ ...codexConfig('HIGH'), externalModels: { defaults: { codexModel: 'gpt-5.5' } } });

      await doctorProvidersCommand({ json: true });
      expect(codexRow(JSON.parse(logs.join('\n')) as Report)).toMatchObject({ model: 'gpt-5.5', modelListed: true });
    });

    it('keeps the table and exit code 0 when codex never answers, and stops at the short limit', async () => {
      process.env.OMC_CODEX_DISCOVERY = '1';
      process.env.OMC_CODEX_DISCOVERY_TIMEOUT_MS = '300';
      process.env.STUB_MODE = 'silent';
      mocks.loadConfig.mockReturnValue(codexConfig('gpt-5.5'));

      const started = Date.now();
      const code = await doctorProvidersCommand({ json: false });

      expect(code).toBe(0);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(logs.join('\n')).toMatch(/^codex\s.*gpt-5\.5 \(no list\)/m);
    });
  });
});

describe('omc doctor providers on Windows', () => {
  const claudeCmd = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd';
  const comSpec = 'C:\\Windows\\System32\\cmd.exe';
  let dir: string;
  let logs: string[];
  let originalPlatform: PropertyDescriptor | undefined;
  let realSpawnSync: typeof spawnSync;

  beforeEach(async () => {
    realSpawnSync = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).spawnSync;
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-doctor-providers-win32-')));
    process.env.ComSpec = comSpec;
    process.env.OMC_PROVIDER_PROFILES_FILE = join(dir, 'missing-providers.jsonc');
    mocks.loadConfig.mockReturnValue({ team: { roleRouting: {} } });
    mocks.probeTeamCli.mockImplementation((provider: string) =>
      provider === 'claude'
        ? { found: true, path: claudeCmd, version: 'claude 2.1.0' }
        : { found: false, error: 'not installed in this test' },
    );
    mocks.probeCli.mockReturnValue({ found: false, error: 'not installed in this test' });
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.mocked(spawnSync).mockImplementation(realSpawnSync);
    vi.restoreAllMocks();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    delete process.env.ComSpec;
    delete process.env.OMC_PROVIDER_PROFILES_FILE;
    rmSync(dir, { recursive: true, force: true });
  });

  it('checks claude auth status through the COMSPEC batch fallback when Node refuses the .cmd directly', async () => {
    vi.mocked(spawnSync).mockImplementation(((file: string) =>
      file === comSpec
        ? { status: 0, signal: null, stdout: '{"authMethod":"claude.ai"}' }
        : { status: null, signal: null, error: Object.assign(new Error('spawnSync EINVAL'), { code: 'EINVAL' }) }) as unknown as typeof spawnSync);

    const code = await doctorProvidersCommand({ json: true });
    const report = JSON.parse(logs.join('\n')) as Report;

    expect(code).toBe(0);
    expect(report.providers.find((p) => p.provider === 'claude')).toMatchObject({ kind: 'cli', status: 'ok', auth: 'claude.ai' });
    expect(report.fixes.join('\n')).not.toContain('claude auth login');
    expect(vi.mocked(spawnSync)).toHaveBeenCalledWith(
      comSpec,
      ['/d', '/s', '/c', `""${claudeCmd}" "auth" "status""`],
      expect.objectContaining({ windowsVerbatimArguments: true, timeout: 3000 }),
    );
  });
});
