/**
 * parseEffectAcceptRules: a rules file is loaded whole or refused whole, and every refusal names the rule it failed on.
 */

import { describe, expect, it } from 'vitest';
import { parseEffectAcceptRules } from '../../scripts/lib/effect-accept.mjs';

describe('effect acceptance rules file', () => {
  const valid = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };

  it('loads a well-formed rule list unchanged', () => {
    expect(parseEffectAcceptRules(JSON.stringify([valid, { ...valid, require: 'strict' }]))).toEqual({
      rules: [valid, { ...valid, require: 'strict' }],
    });
  });

  it.each([
    ['not JSON', '{not json', 'not JSON'],
    ['a non-array', JSON.stringify({ ...valid }), 'not an array'],
    ['a null rule', JSON.stringify([null]), 'rule 0: not an object'],
    ['a string rule', JSON.stringify(['Bash']), 'rule 0: not an object'],
    ['an array rule', JSON.stringify([[]]), 'rule 0: not an object'],
    ['an unknown field', JSON.stringify([{ ...valid, requires: 'strict' }]), 'rule 0: unknown field requires'],
    ['an empty tool', JSON.stringify([{ ...valid, tool: '' }]), 'rule 0: tool must be a non-empty string'],
    ['a non-string match', JSON.stringify([{ ...valid, match: 1 }]), 'rule 0: match must be a non-empty string'],
    ['an empty match', JSON.stringify([{ ...valid, match: '' }]), 'rule 0: match must be a non-empty string'],
    ['a bad effect_kind', JSON.stringify([{ ...valid, effect_kind: 'Release Now' }]), 'rule 0: effect_kind is not valid'],
    ['an unknown require value', JSON.stringify([{ ...valid, require: 'loose' }]), 'rule 0: require must be strict or explicit_no_blind_retry'],
    [
      'explicit_no_blind_retry without an owner authorization',
      JSON.stringify([{ ...valid, require: 'explicit_no_blind_retry' }]),
      'rule 0: explicit_no_blind_retry needs owner_authorization_ref',
    ],
    [
      'an owner authorization without explicit_no_blind_retry',
      JSON.stringify([{ ...valid, owner_authorization_ref: 'ref-1' }]),
      'rule 0: owner_authorization_ref needs explicit_no_blind_retry',
    ],
    ['a bad rule after a good one', JSON.stringify([valid, { ...valid, match: '' }]), 'rule 1: match must be a non-empty string'],
  ])('refuses the whole file for %s', (_name, text, error) => {
    expect(parseEffectAcceptRules(text)).toEqual({ rules: [], error });
  });

  it('accepts an explicit_no_blind_retry rule that names its owner authorization', () => {
    const rule = { ...valid, require: 'explicit_no_blind_retry', owner_authorization_ref: 'ref-1' };
    expect(parseEffectAcceptRules(JSON.stringify([rule]))).toEqual({ rules: [rule] });
  });
});
