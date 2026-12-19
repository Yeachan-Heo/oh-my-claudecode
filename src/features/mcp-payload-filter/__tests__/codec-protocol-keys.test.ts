import { describe, expect, it } from 'vitest';
import { createTermMatcher, decodeValue, encodeValue } from '../codec.js';

// The codec encodes object keys and string values alike, so a term that occurs in a protocol key or value changes the
// protocol too. These tests pin that limit: the rule is an open decision (see the PR text), and the tests keep the
// current behaviour visible until it is decided.
describe('payload codec and protocol words', () => {
  it('encodes a protocol key that contains a term, so the client no longer finds the key', () => {
    const matcher = createTermMatcher(['tool'])!;
    const encoded = encodeValue({ tools: [{ name: 'open' }] }, matcher) as Record<string, unknown>;
    expect(Object.keys(encoded)).toEqual(['[[x:746f6f6c]]s']);
    expect(decodeValue(encoded, matcher)).toEqual({ tools: [{ name: 'open' }] });
  });

  it('encodes the discriminator value "text" when a term is text, so a content block loses its type', () => {
    const matcher = createTermMatcher(['text'])!;
    const encoded = encodeValue({ content: [{ type: 'text', text: 'x' }] }, matcher);
    expect(encoded).toEqual({ content: [{ type: '[[x:74657874]]', '[[x:74657874]]': 'x' }] });
  });
});
