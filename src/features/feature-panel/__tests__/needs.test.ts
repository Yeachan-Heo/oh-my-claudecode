import { describe, expect, it } from 'vitest';
import { missingNeeds, requiredChoices, type NeedContext } from '../needs.js';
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

describe('requiredChoices for an env need that names a variable no feature switches', () => {
  // OMC_TELEGRAM is the switch of the telegram feature; OMC_EMAIL_AUTHSERV_ID is a value the user types.
  const need: Need = { kind: 'env', anyOf: ['OMC_TELEGRAM', 'OMC_EMAIL_AUTHSERV_ID'] };

  it('names the feature that switches the other variable while the variable with no switch is unset', () => {
    expect(requiredChoices([need], contextWith({}))).toEqual([['telegram']]);
  });

  it('names nothing while the variable with no switch holds, so turning the feature off keeps the need met', () => {
    expect(requiredChoices([need], contextWith({ OMC_EMAIL_AUTHSERV_ID: 'mx.example.test' }))).toEqual([]);
  });

  it('names the feature of a variable that it switches alone', () => {
    expect(requiredChoices([{ kind: 'env', anyOf: ['OMC_TELEGRAM'] }], contextWith({ OMC_TELEGRAM: '1' }))).toEqual([['telegram']]);
  });
});
