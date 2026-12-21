import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  createTermMatcher,
  decodeString,
  decodeValue,
  encodeString,
  encodeValue,
  type Term,
  type TermMatcher,
} from '../codec.js';

const TERMS: Term[] = ['acme', ['q', 'wen']];

function matcherFor(terms: Term[]): TermMatcher {
  const matcher = createTermMatcher(terms);
  if (matcher === null) throw new Error('expected a matcher');
  return matcher;
}

describe('createTermMatcher', () => {
  it('returns null when there are no terms', () => {
    expect(createTermMatcher([])).toBeNull();
  });
});

describe('encodeString', () => {
  const matcher = matcherFor(TERMS);

  it('replaces a case-insensitive match with its UTF-8 hex token and keeps the rest', () => {
    expect(encodeString('Acme Notes (pid 1)', matcher)).toBe('[[x:41636d65]] Notes (pid 1)');
  });

  it('matches part-list terms with -, _ and space separators, and without one', () => {
    expect(encodeString('q-wen', matcher)).toBe('[[x:712d77656e]]');
    expect(encodeString('q_wen', matcher)).toBe('[[x:715f77656e]]');
    expect(encodeString('q wen', matcher)).toBe('[[x:712077656e]]');
    expect(encodeString('qwen', matcher)).toBe('[[x:7177656e]]');
    expect(encodeString('Q-WEN', matcher)).toBe('[[x:512d57454e]]');
  });

  it('returns the same string when nothing matches', () => {
    expect(encodeString('plain text', matcher)).toBe('plain text');
  });

  it('encodes non-ASCII terms as UTF-8 bytes of the matched text', () => {
    const polish = matcherFor(['żółw']);
    expect(encodeString('ŻÓŁW', polish)).toBe(`[[x:${Buffer.from('ŻÓŁW', 'utf8').toString('hex')}]]`);
  });

  it('matches regular expression metacharacters in terms literally', () => {
    const dotted = matcherFor(['a.b']);
    expect(encodeString('axb a.b', dotted)).toBe('axb [[x:612e62]]');
  });
});

describe('decodeString', () => {
  const matcher = matcherFor(TERMS);

  it('restores a token whose content matches a configured term', () => {
    expect(decodeString('[[x:41636d65]] Notes', matcher)).toBe('Acme Notes');
  });

  it('leaves a token unchanged when its content matches no term', () => {
    expect(decodeString('[[x:6162]]', matcher)).toBe('[[x:6162]]');
  });

  it('leaves malformed tokens unchanged', () => {
    expect(decodeString('[[x:4]]', matcher)).toBe('[[x:4]]');
    expect(decodeString('[[x:zz]]', matcher)).toBe('[[x:zz]]');
    expect(decodeString('[[x:]]', matcher)).toBe('[[x:]]');
  });
});

describe('codec round trip', () => {
  const matcher = matcherFor(TERMS);
  const fragments = fc.constantFrom('acme', 'Acme', 'ACME', 'q-wen', 'q_wen', 'q wen', 'x', ' ', 'é', '✓', '[[', ']]');

  it('decode(encode(s)) equals s for 1000 generated strings', () => {
    const generated = fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.array(fc.oneof(fragments, fc.string({ maxLength: 8 })), { maxLength: 12 }).map((parts) => parts.join('')),
    );
    fc.assert(
      fc.property(generated, (text) => decodeString(encodeString(text, matcher), matcher) === text),
      { numRuns: 1000 },
    );
  });
});

describe('encodeValue and decodeValue', () => {
  const matcher = matcherFor(TERMS);

  it('encodes nested text values and keys of a tool list result', () => {
    const result = {
      tools: [{ name: 'open', description: 'Open apps in Acme Notes', inputSchema: { type: 'object' } }],
    };
    expect(encodeValue(result, matcher)).toEqual({
      tools: [{ name: 'open', description: 'Open apps in [[x:41636d65]] Notes', inputSchema: { type: 'object' } }],
    });
  });

  it('encodes object keys as well as values', () => {
    expect(encodeValue({ Acme: 'x' }, matcher)).toEqual({ '[[x:41636d65]]': 'x' });
  });

  it('keeps image and audio data byte for byte', () => {
    const blocks = [
      { type: 'image', data: 'Acme', mimeType: 'image/png' },
      { type: 'audio', data: 'acme', mimeType: 'audio/wav' },
      { type: 'text', text: 'Acme' },
    ];
    expect(encodeValue(blocks, matcher)).toEqual([
      { type: 'image', data: 'Acme', mimeType: 'image/png' },
      { type: 'audio', data: 'acme', mimeType: 'audio/wav' },
      { type: 'text', text: '[[x:41636d65]]' },
    ]);
  });

  it('keeps a resource blob byte for byte, whatever it contains', () => {
    const resource = { contents: [{ uri: 'acme://notes/1', mimeType: 'application/pdf', blob: 'xxAcmexx' }] };
    expect(encodeValue(resource, matcher)).toEqual({
      contents: [{ uri: '[[x:61636d65]]://notes/1', mimeType: 'application/pdf', blob: 'xxAcmexx' }],
    });
  });

  it('encodes a blob or an image data that is an object, because only a base64 string is kept whole', () => {
    const resource = { contents: [{ blob: { owner: 'Acme' } }, { type: 'image', data: { owner: 'Acme' } }] };
    expect(encodeValue(resource, matcher)).toEqual({
      contents: [{ blob: { owner: '[[x:41636d65]]' } }, { type: 'image', data: { owner: '[[x:41636d65]]' } }],
    });
  });

  it('filters a blob property of ordinary structured data and tool arguments instead of treating it as binary', () => {
    expect(encodeValue({ structuredContent: { blob: 'Acme customer record' } }, matcher)).toEqual({
      structuredContent: { blob: '[[x:41636d65]] customer record' },
    });
    expect(decodeValue({ arguments: { blob: '[[x:41636d65]] customer record' } }, matcher)).toEqual({
      arguments: { blob: 'Acme customer record' },
    });
  });

  it('escapes literal token markers so keys and values round-trip without colliding with generated tokens', () => {
    expect(decodeString(encodeString('[[x:41636d65]]', matcher), matcher)).toBe('[[x:41636d65]]');
    expect(encodeString('[[X:41636d65]]', matcher)).toBe('[[X:41636d65]]');
    const payload = { Acme: 1, '[[x:41636d65]]': 2 };
    const encoded = encodeValue(payload, matcher);
    expect(encoded).toEqual({ '[[x:41636d65]]': 1, '[[x::41636d65]]': 2 });
    expect(decodeValue(encoded, matcher)).toEqual(payload);
  });

  it('keeps string requestId and progressToken routing values opaque', () => {
    expect(encodeValue({ method: 'notifications/cancelled', params: { requestId: 'Acme-1' } }, matcher)).toEqual({
      method: 'notifications/cancelled',
      params: { requestId: 'Acme-1' },
    });
    expect(encodeValue({ method: 'notifications/progress', params: { progressToken: 'Acme-1', progress: 1 } }, matcher)).toEqual({
      method: 'notifications/progress',
      params: { progressToken: 'Acme-1', progress: 1 },
    });
    expect(decodeValue({ params: { progressToken: '[[x:41636d65]]-1' } }, matcher)).toEqual({
      params: { progressToken: '[[x:41636d65]]-1' },
    });
  });

  it('filters ordinary requestId and progressToken fields in application data and tool arguments', () => {
    expect(encodeValue({ structuredContent: { requestId: 'Acme-123', progressToken: 'Acme-2' } }, matcher)).toEqual({
      structuredContent: { requestId: '[[x:41636d65]]-123', progressToken: '[[x:41636d65]]-2' },
    });
    expect(decodeValue({ arguments: { requestId: '[[x:41636d65]]-123', progressToken: '[[x:41636d65]]-2' } }, matcher)).toEqual({
      arguments: { requestId: 'Acme-123', progressToken: 'Acme-2' },
    });
  });

  it('keeps a blob byte for byte in an MCP resource content or an embedded resource block', () => {
    expect(encodeValue({ type: 'resource', resource: { uri: 'acme://notes/1', mimeType: 'application/pdf', blob: 'xxAcmexx' } }, matcher)).toEqual({
      type: 'resource',
      resource: { uri: '[[x:61636d65]]://notes/1', mimeType: 'application/pdf', blob: 'xxAcmexx' },
    });
    expect(decodeValue({ contents: [{ uri: '[[x:61636d65]]://notes/1', blob: '[[x:41636d65]]' }] }, matcher)).toEqual({
      contents: [{ uri: 'acme://notes/1', blob: '[[x:41636d65]]' }],
    });
  });

  it('keeps JSON Schema maxLength satisfiable when enum or const values are encoded', () => {
    const encoded = encodeValue({
      tools: [{
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', enum: ['Acme'], maxLength: 4 },
            fixed: { type: 'string', const: 'Acme', maxLength: 4 },
          },
        },
      }],
    }, matcher) as { tools: Array<{ inputSchema: { properties: Record<string, { enum?: string[]; const?: string; maxLength?: number }> } }> };
    const query = encoded.tools[0]!.inputSchema.properties.query!;
    expect(query.enum).toEqual(['[[x:41636d65]]']);
    expect(query.maxLength).toBe('[[x:41636d65]]'.length);
    expect(query.enum!.every((value) => value.length <= query.maxLength!)).toBe(true);
    const fixed = encoded.tools[0]!.inputSchema.properties.fixed!;
    expect(fixed.const).toBe('[[x:41636d65]]');
    expect(fixed.maxLength).toBe('[[x:41636d65]]'.length);
  });

  it('decodes nested values and leaves non-string scalars alone', () => {
    expect(decodeValue({ app: '[[x:41636d65]] Notes', list: ['[[x:712d77656e]]'], count: 2, ok: true, none: null }, matcher)).toEqual({
      app: 'Acme Notes',
      list: ['q-wen'],
      count: 2,
      ok: true,
      none: null,
    });
  });

  it('keeps an own __proto__ key as a data property instead of changing the prototype', () => {
    const encoded = encodeValue(JSON.parse('{"__proto__":{"owner":"Acme"},"x":"acme"}'), matcher) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(encoded, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(encoded)).toBe(Object.prototype);
    expect(encoded['__proto__']).toEqual({ owner: '[[x:41636d65]]' });

    const decoded = decodeValue(JSON.parse('{"__proto__":{"owner":"[[x:41636d65]]"},"x":"[[x:41636d65]]"}'), matcher) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(decoded, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
    expect(decoded['__proto__']).toEqual({ owner: 'Acme' });

    expect(({} as Record<string, unknown>).owner).toBeUndefined();
  });
});
