import { describe, expect, it } from 'vitest';
import type { ConfigJson } from '../config-store.js';
import { missingNeeds, type NeedContext } from '../needs.js';
import { REGISTRY } from '../registry.js';

const exaNeeds = REGISTRY.features.find((feature) => feature.id === 'exa')?.needs ?? [];

/** A context whose environment is `env` and whose config file holds `config`, keyed by path. */
function contextWith(env: Record<string, string>, config: Record<string, ConfigJson> = {}): NeedContext {
  return {
    envValue: (name) => env[name],
    processEnv: {},
    featureOn: () => false,
    config: (_file, path) => (path in config ? { ok: true, present: true, value: config[path] } : { ok: true, present: false }),
  };
}

describe('the exa feature needs a key from the environment or from the config file', () => {
  it('has a need', () => {
    expect(exaNeeds).not.toHaveLength(0);
  });

  it('is met by the key in the config file alone', () => {
    expect(missingNeeds(exaNeeds, contextWith({}, { 'mcpServers.exa.apiKey': 'key-in-file' }))).toEqual([]);
  });

  it('is met by EXA_API_KEY alone', () => {
    expect(missingNeeds(exaNeeds, contextWith({ EXA_API_KEY: 'key-in-env' }))).toEqual([]);
  });

  it('is missing when neither the variable nor the config key is set, and names both without any value', () => {
    expect(missingNeeds(exaNeeds, contextWith({}))).toEqual([
      'Set EXA_API_KEY. Or: Set mcpServers.exa.apiKey in the config file.',
    ]);
  });
});
