import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { getContract, type CliAgentType } from '../model-contract.js';
import { registerCustomProviders, installCustomProviders } from '../custom-providers.js';
import { isKnownProvider, type CustomProviderName } from '../providers.js';

const mycli = 'mycli' as CustomProviderName as CliAgentType;
const section = { mycli: { binary: 'mycli' } };

describe('team.customProviders switch', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    installCustomProviders({});
    warn.mockRestore();
  });

  it('ignores the section when OMC_TEAM_CUSTOM_PROVIDERS is not 1', () => {
    registerCustomProviders(section, {});
    expect(isKnownProvider('mycli')).toBe(false);
    expect(() => getContract(mycli)).toThrow('Unknown agent type: mycli');
  });

  it('ignores the section when the switch holds any value other than 1', () => {
    registerCustomProviders(section, { OMC_TEAM_CUSTOM_PROVIDERS: 'true' });
    expect(isKnownProvider('mycli')).toBe(false);
  });

  it('registers the section when OMC_TEAM_CUSTOM_PROVIDERS is 1', () => {
    registerCustomProviders(section, { OMC_TEAM_CUSTOM_PROVIDERS: '1' });
    expect(isKnownProvider('mycli')).toBe(true);
    expect(getContract(mycli).binary).toBe('mycli');
  });

  it('warns once per process that the section is ignored, and stays silent when absent', async () => {
    vi.resetModules();
    const fresh = await import('../custom-providers.js');
    fresh.registerCustomProviders(section, {});
    fresh.registerCustomProviders(section, {});
    fresh.registerCustomProviders(undefined, {});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('OMC_TEAM_CUSTOM_PROVIDERS=1');
  });

  it('does not validate a section it ignores', () => {
    expect(() => registerCustomProviders({ codex: { binary: 'mycli' } }, {})).not.toThrow();
  });
});
