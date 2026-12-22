import { describe, expect, it } from 'vitest';
import { createTermMatcher, decodeValue, encodeValue } from '../codec.js';

// The codec never rewrites a protocol key (a word of the MCP messages, see MCP_PROTOCOL_WORDS). It filters the values and
// the other keys. A term inside a protocol word is reported when the config loads; a value that equals one is still filtered.
describe('payload codec and protocol words', () => {
  it('leaves a protocol key that contains a term as it is, so the client still finds the key', () => {
    const matcher = createTermMatcher(['tool'])!;
    expect(encodeValue({ tools: [{ name: 'open' }] }, matcher)).toEqual({ tools: [{ name: 'open' }] });
  });

  it('leaves the protocol keys of a frame as they are, and still filters the same word in a text value', () => {
    const matcher = createTermMatcher(['tools'])!;
    const encoded = encodeValue({ tools: [{ name: 'list', description: 'tools here' }] }, matcher);
    expect(encoded).toEqual({ tools: [{ name: 'list', description: '[[x:746f6f6c73]] here' }] });
  });

  it('filters a value that equals a protocol word, so a content block loses its type', () => {
    const matcher = createTermMatcher(['text'])!;
    const encoded = encodeValue({ content: [{ type: 'text', text: 'x' }] }, matcher);
    expect(encoded).toEqual({ content: [{ type: '[[x:74657874]]', text: 'x' }] });
  });

  it('protects the MCP contents key and JSON Schema structural keywords from key rewriting', () => {
    const contentsMatcher = createTermMatcher(['contents'])!;
    expect(encodeValue({ contents: [{ uri: 'x', text: 'contents' }] }, contentsMatcher)).toEqual({
      contents: [{ uri: 'x', text: '[[x:636f6e74656e7473]]' }],
    });
    const schemaMatcher = createTermMatcher(['allOf', 'additionalProperties'])!;
    expect(encodeValue({ inputSchema: { allOf: [{ type: 'object' }], additionalProperties: false } }, schemaMatcher)).toEqual({
      inputSchema: { allOf: [{ type: 'object' }], additionalProperties: false },
    });
  });

  it('escapes generated token delimiters in patternProperties regex keys and pattern values, so the regex still matches', () => {
    const matcher = createTermMatcher(['Acme'])!;
    const schema = {
      inputSchema: {
        type: 'object',
        patternProperties: { '^Acme_': { type: 'string', pattern: '^Acme-' } },
        additionalProperties: false,
      },
    };
    const encoded = encodeValue(schema, matcher) as {
      inputSchema: { patternProperties: Record<string, { pattern: string }> };
    };
    const patternKey = Object.keys(encoded.inputSchema.patternProperties)[0]!;
    expect(patternKey).toBe('^\\[\\[x:41636d65\\]\\]_');
    expect(new RegExp(patternKey).test('[[x:41636d65]]_id')).toBe(true);
    const valuePattern = encoded.inputSchema.patternProperties[patternKey]!.pattern;
    expect(valuePattern).toBe('^\\[\\[x:41636d65\\]\\]-');
    expect(new RegExp(valuePattern).test('[[x:41636d65]]-id')).toBe(true);
    expect(decodeValue(encoded, matcher)).toEqual(schema);
  });

  it('rewrites JSON Pointer $ref segments together with encoded $defs keys, with pointer and URI-fragment escaping', () => {
    const matcher = createTermMatcher(['Acme/Widget'])!;
    const schema = {
      inputSchema: {
        $defs: { 'Acme/Widget': { type: 'string' } },
        $ref: '#/$defs/Acme~1Widget',
      },
    };
    const encoded = encodeValue(schema, matcher) as {
      inputSchema: { $defs: Record<string, unknown>; $ref: string };
    };
    const encodedKey = Object.keys(encoded.inputSchema.$defs)[0]!;
    expect(encodedKey).toBe('[[x:41636d652f576964676574]]');
    expect(encoded.inputSchema.$ref).toBe('#/$defs/%5B%5Bx:41636d652f576964676574%5D%5D');
    // A schema-resolving client percent-decodes the fragment and JSON-Pointer-unescapes its segments.
    const segment = decodeURIComponent(encoded.inputSchema.$ref.slice('#/$defs/'.length)).replace(/~1/g, '/').replace(/~0/g, '~');
    expect(segment).toBe(encodedKey);
    expect(decodeValue(encoded, matcher)).toEqual(schema);
  });
});
