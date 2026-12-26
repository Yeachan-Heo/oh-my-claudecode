import { describe, expect, it } from 'vitest';

import { createMagicKeywordProcessor, detectMagicKeywords } from '../magic-keywords.js';

describe('magic keyword triggers end on their own letters', () => {
  it('matches a custom trigger that ends in a non-ASCII letter', () => {
    expect(detectMagicKeywords('znajdź src/hooks', { search: ['znajdź'] })).toEqual(['znajdź']);
    expect(createMagicKeywordProcessor({ search: ['znajdź'] })('znajdź src/hooks')).toContain('[search-mode]');
  });

  it('does not match a non-ASCII trigger that is the start of a longer word', () => {
    expect(detectMagicKeywords('znajdźmy src/hooks', { search: ['znajdź'] })).toEqual([]);
  });

  it('keeps ASCII whole-word matching: find matches, finding does not', () => {
    expect(detectMagicKeywords('find the bug')).toContain('find');
    expect(detectMagicKeywords('finding the bug')).not.toContain('find');
  });
});
