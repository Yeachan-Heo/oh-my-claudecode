import { describe, expect, it } from 'vitest';
import {
  CACHE_VERSION,
  DEFAULT_BUDGET_TOKENS,
  MAX_BUDGET_TOKENS,
  repoMapStartBudgetChars,
  repoMapStartEnabled,
  repoMapStartTokens,
} from '../../scripts/lib/repo-map-config.mjs';

// The cache version and the budget limits live once, in scripts/lib/repo-map-config.mjs: the repo_map tool and the
// SessionStart block both read them from there.
describe('repo map settings', () => {
  it('caps the budget at the maximum and falls back to the default', () => {
    expect(repoMapStartTokens({ OMC_REPO_MAP_START_TOKENS: '99999' })).toBe(MAX_BUDGET_TOKENS);
    expect(repoMapStartTokens({ OMC_REPO_MAP_START_TOKENS: '0' })).toBe(DEFAULT_BUDGET_TOKENS);
    expect(repoMapStartTokens({})).toBe(DEFAULT_BUDGET_TOKENS);
  });

  it('keeps the cache format version of the tool', () => {
    expect(CACHE_VERSION).toBe(1);
  });

  it('adds the budget and its tags to the SessionStart budget only with the switch on', () => {
    expect(repoMapStartEnabled({ OMC_REPO_MAP_START: '1' })).toBe(true);
    expect(repoMapStartBudgetChars({ OMC_REPO_MAP_START: '1' })).toBe(DEFAULT_BUDGET_TOKENS * 4 + 32);
    expect(repoMapStartEnabled({})).toBe(false);
    expect(repoMapStartBudgetChars({})).toBe(0);
  });
});
