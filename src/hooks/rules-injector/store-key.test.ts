import { describe, expect, it } from 'vitest';
import { injectedRulesStoreKey } from './storage.js';

describe('injectedRulesStoreKey', () => {
  it('keeps a plain agent id unchanged', () => {
    expect(injectedRulesStoreKey('sess-1', 'agent_42')).toBe('sess-1.agent_42');
  });

  it('uses the session id alone when there is no agent id', () => {
    expect(injectedRulesStoreKey('sess-1', '')).toBe('sess-1');
  });

  it('keeps a path-traversal agent id as one safe name part', () => {
    expect(injectedRulesStoreKey('sess-1', '../x')).toMatch(/^sess-1\.___x-[0-9a-f]{10}$/);
  });

  it('keeps a colon agent id apart from the same id with an underscore', () => {
    const colon = injectedRulesStoreKey('sess-1', 'a:b');
    expect(colon).toMatch(/^sess-1\.a_b-[0-9a-f]{10}$/);
    expect(colon).not.toBe(injectedRulesStoreKey('sess-1', 'a_b'));
  });
});
