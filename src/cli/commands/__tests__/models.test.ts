import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginConfig } from '../../../shared/types.js';

const mocks = vi.hoisted(() => ({ discover: vi.fn(), loadConfig: vi.fn() }));

vi.mock('../../../lib/codex-model-discovery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/codex-model-discovery.js')>()),
  discoverCodexModels: mocks.discover,
}));

vi.mock('../../../config/loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/loader.js')>()),
  loadConfig: mocks.loadConfig,
}));

import { codexDiscoveryWarnings, MODELS_USAGE, modelsCommand } from '../models.js';

const savedEnv = { ...process.env };

describe('omc models discover', () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('OMC_')) delete process.env[key];
    }
    mocks.loadConfig.mockReturnValue({} as PluginConfig);
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mocks.discover.mockReset();
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });

  it('prints the list as JSON, marks the configured codex model as listed, and exits 0', async () => {
    mocks.discover.mockResolvedValue({ models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }], entitlement: 'unverified' });

    const code = await modelsCommand(['discover', 'codex', '--json']);

    expect(code).toBe(0);
    expect(JSON.parse(logs.join('\n'))).toEqual({
      provider: 'codex',
      model: 'gpt-5.3-codex',
      modelListed: true,
      models: [{ id: 'gpt-5.5' }, { id: 'gpt-5.3-codex' }],
      entitlement: 'unverified',
    });
  });

  it('exits 0 with modelListed null when the account is not signed in', async () => {
    mocks.discover.mockResolvedValue({ models: [], entitlement: 'unverified', reason: 'unauthorized', message: 'no account' });

    const code = await modelsCommand(['discover', '--json']);

    expect(code).toBe(0);
    expect(JSON.parse(logs.join('\n'))).toMatchObject({ modelListed: null, reason: 'unauthorized' });
  });

  it('answers a usage error with exit code 2 for any other subcommand or provider', async () => {
    expect(await modelsCommand(['discover', 'gemini'])).toBe(2);
    expect(await modelsCommand(['list'])).toBe(2);
    expect(errors.join('\n')).toContain(MODELS_USAGE);
    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it('warns in config validation only when the codex model is missing from the list or no list was read', async () => {
    const cfg = {} as PluginConfig;

    mocks.discover.mockResolvedValue({ models: [{ id: 'gpt-5.5' }], entitlement: 'unverified' });
    const missing = await codexDiscoveryWarnings(cfg);
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain('gpt-5.3-codex');

    mocks.discover.mockResolvedValue({ models: [{ id: 'gpt-5.3-codex' }], entitlement: 'unverified' });
    expect(await codexDiscoveryWarnings(cfg)).toEqual([]);

    mocks.discover.mockResolvedValue({ models: [{ id: 'gpt-5.3-codex', hint: true }], entitlement: 'unverified', reason: 'not_installed' });
    const unavailable = await codexDiscoveryWarnings(cfg);
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]).toContain('not_installed');
  });
});
