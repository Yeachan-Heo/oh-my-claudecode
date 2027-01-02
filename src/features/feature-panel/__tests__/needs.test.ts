import { describe, expect, it } from 'vitest';
import { missingNeeds, type NeedContext } from '../needs.js';
import { REGISTRY } from '../registry.js';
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

describe('tools-web credential needs', () => {
  const needs = REGISTRY.features.find((feature) => feature.id === 'tools-web')?.needs ?? [];

  it('requires the Context.dev key only when that provider is selected', () => {
    const explicit = { OMC_WEB_SEARCH_PROVIDER: ' ContextDev ' };
    expect(missingNeeds(needs, contextWith({ ...explicit, BRAVE_API_KEY: 'brave-fixture' })))
      .toEqual(['Set CONTEXT_DEV_API_KEY.']);
    expect(missingNeeds(needs, contextWith({ ...explicit, CONTEXT_DEV_API_KEY: 'context-fixture' }))).toEqual([]);
    expect(missingNeeds(needs, contextWith({ CONTEXT_DEV_API_KEY: 'context-fixture' })).join(' '))
      .toContain('BRAVE_API_KEY');
    expect(missingNeeds(needs, contextWith({ BRAVE_API_KEY: 'brave-fixture' }))).toEqual([]);
  });

  it.each(['', ' \t ', 'two words', 'first\nsecond', 'not-ascii-\u00e9'])(
    'reports a missing Context.dev credential for an invalid value (%j)',
    (key) => {
      expect(missingNeeds(needs, contextWith({
        OMC_WEB_SEARCH_PROVIDER: 'contextdev',
        CONTEXT_DEV_API_KEY: key,
        BRAVE_API_KEY: 'brave-fixture',
      }))).toEqual(['Set CONTEXT_DEV_API_KEY.']);
    },
  );

  it('accepts a Context.dev key with surrounding whitespace', () => {
    expect(missingNeeds(needs, contextWith({
      OMC_WEB_SEARCH_PROVIDER: 'contextdev',
      CONTEXT_DEV_API_KEY: ' \tcontext-fixture ',
    }))).toEqual([]);
  });
});
