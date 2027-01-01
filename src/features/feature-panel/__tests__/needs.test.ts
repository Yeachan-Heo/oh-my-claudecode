import { describe, expect, it } from 'vitest';
import { missingNeeds, type NeedContext } from '../needs.js';
import type { Need } from '../types.js';

/** A context whose variables are `env`; no program, feature or config key is set. */
function contextWith(env: Record<string, string>): NeedContext {
  return {
    envValue: (name) => env[name],
    processEnv: { PATH: '' },
    featureOn: () => false,
    config: () => ({ ok: true, present: false }),
  };
}

describe('missingNeeds for a listed item', () => {
  const git: Need = { kind: 'listed', env: 'OMC_ENABLE_TOOLS', item: 'git' };

  it('counts a tool group that OMC_ENABLE_TOOLS names in capitals as listed', () => {
    expect(missingNeeds([git], contextWith({ OMC_ENABLE_TOOLS: 'GIT' }))).toEqual([]);
  });

  it('still asks for a tool group that OMC_ENABLE_TOOLS does not name', () => {
    expect(missingNeeds([git], contextWith({ OMC_ENABLE_TOOLS: 'ssh' }))).toEqual(['Add git to OMC_ENABLE_TOOLS.']);
  });

  it('keeps a list that is not a tool group case-sensitive', () => {
    const email: Need = { kind: 'listed', env: 'OMC_CHANNEL_SOURCES', item: 'email' };
    expect(missingNeeds([email], contextWith({ OMC_CHANNEL_SOURCES: 'EMAIL' }))).toEqual(['Add email to OMC_CHANNEL_SOURCES.']);
    expect(missingNeeds([email], contextWith({ OMC_CHANNEL_SOURCES: 'email' }))).toEqual([]);
  });
});
