import { describe, expect, it } from 'vitest';

import { createMagicKeywordProcessor, detectMagicKeywords } from '../magic-keywords.js';

describe('magic keyword triggers: ASCII words keep their boundary', () => {
  it('matches an ASCII built-in word next to Hangul, Chinese or Japanese text, as before', () => {
    expect(detectMagicKeywords('search해줘 src/hooks')).toContain('search');
    expect(detectMagicKeywords('帮我analyze一下')).toContain('analyze');
    expect(createMagicKeywordProcessor()('帮我analyze一下')).toContain('[analyze-mode]');
  });

  it('keeps find whole-word: finding does not match', () => {
    expect(detectMagicKeywords('find the bug')).toContain('find');
    expect(detectMagicKeywords('finding the bug')).not.toContain('find');
  });
});

describe('magic keyword triggers: a non-ASCII edge uses the Unicode boundary', () => {
  it('matches a custom trigger that ends in a non-ASCII letter', () => {
    expect(detectMagicKeywords('znajdź src/hooks', { search: ['znajdź'] })).toEqual(['znajdź']);
    expect(createMagicKeywordProcessor({ search: ['znajdź'] })('znajdź src/hooks')).toContain('[search-mode]');
  });

  it('does not match a non-ASCII trigger that is the start of a longer word', () => {
    expect(detectMagicKeywords('znajdźmy src/hooks', { search: ['znajdź'] })).toEqual([]);
  });

  it('matches a Hangul custom trigger between spaces, and not inside a longer Hangul word', () => {
    const processPrompt = createMagicKeywordProcessor({ search: ['찾아줘'] });
    expect(processPrompt('지금 찾아줘 src/hooks')).toContain('[search-mode]');
    expect(detectMagicKeywords('지금 찾아줘요 src/hooks', { search: ['찾아줘'] })).toEqual([]);
  });

  it('matches a Chinese custom trigger between spaces', () => {
    expect(detectMagicKeywords('请 找一下 src/hooks', { search: ['找一下'] })).toEqual(['找一下']);
  });

  it('matches an ASCII custom trigger next to CJK text, since its edges are ASCII', () => {
    expect(detectMagicKeywords('帮我reflect一下', { ultrathink: ['reflect'] })).toEqual(['reflect']);
    expect(detectMagicKeywords('reflecting on the bug', { ultrathink: ['reflect'] })).toEqual([]);
  });
});

describe('magic keyword triggers: ASCII punctuation at an edge uses the Unicode boundary', () => {
  it('matches #deep after a space, and not after a letter', () => {
    expect(detectMagicKeywords('say #deep now', { ultrathink: ['#deep'] })).toEqual(['#deep']);
    expect(detectMagicKeywords('a#deep now', { ultrathink: ['#deep'] })).toEqual([]);
  });

  it('matches c++ before a space, not before a letter, and not after a letter at its start', () => {
    expect(detectMagicKeywords('c++ is fast', { ultrathink: ['c++'] })).toEqual(['c++']);
    expect(detectMagicKeywords('c++x is fast', { ultrathink: ['c++'] })).toEqual([]);
    expect(detectMagicKeywords('mc++ is fast', { ultrathink: ['c++'] })).toEqual([]);
  });
});
