import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConfigJson } from '../config-store.js';
import { missingNeeds, type NeedContext } from '../needs.js';
import { REGISTRY } from '../registry.js';

const exaNeeds = REGISTRY.features.find((feature) => feature.id === 'exa')?.needs ?? [];

const ISOLATED_VARIABLES = ['HOME', 'USERPROFILE', 'OMC_HOME'];
const saved = new Map<string, string | undefined>();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'omc-exa-'));
  for (const name of ISOLATED_VARIABLES) {
    saved.set(name, process.env[name]);
    process.env[name] = dir;
  }
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  rmSync(dir, { recursive: true, force: true });
});

/** A context whose environment is `env` and whose config file holds `config`, keyed by path. The project directory is the temporary one. */
function contextWith(env: Record<string, string>, config: Record<string, ConfigJson> = {}): NeedContext {
  return {
    envValue: (name) => env[name],
    processEnv: {},
    cwd: dir,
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

  it('is met by mcpServers.exa.apiKey in .claude/omc.jsonc alone, which the loader merges over the user file', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ mcpServers: { exa: { apiKey: 'key-in-project' } } }));
    expect(missingNeeds(exaNeeds, contextWith({}))).toEqual([]);
  });
});
