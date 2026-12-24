/* global Buffer */
// Fallback profile of the account pool, pure part: the request body keeps every byte except the value of its top-level
// "model" member, the model id is mapped by tier, and a history with thinking blocks is not sent to the fallback profile.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const require = createRequire(import.meta.url);
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const { hasThinkingBlock, mapModel, parseBody, replaceModel } = require(join(LIB, 'fallback-route.cjs'));

const profileOf = (opus, sonnet, haiku) => ({
  models: { opus: { id: opus }, sonnet: { id: sonnet }, ...(haiku === undefined ? {} : { haiku: { id: haiku } }), default: 'sonnet' },
});

describe('fallback route: request body', () => {
  it('replaces only the value of the top-level model member; every other byte of the body stays', () => {
    const text = [
      '{',
      '  "messages": [{"role": "user", "content": "see \\"model\\": \\"acme-large\\" and café"}],',
      '  "model" : "acme-large",',
      '  "system": "zażółć gęślą jaźń",',
      '  "stream": true,',
      '  "max_tokens": 16 }',
    ].join('\n');
    const body = Buffer.from(text, 'utf8');
    const out = replaceModel(body, 'beta-large');
    expect(out).not.toBeNull();
    expect(out.toString('utf8')).toBe(text.replace('"model" : "acme-large"', '"model" : "beta-large"'));
  });

  it('replaces a model value written with escapes as one whole string', () => {
    const out = replaceModel(Buffer.from('{"model":"acme\\u002dlarge"}'), 'beta-large');
    expect(out.toString('utf8')).toBe('{"model":"beta-large"}');
  });

  it('returns null when the top-level model is missing, not a string, given twice, nested only, or the body is not an object', () => {
    expect(replaceModel(Buffer.from('{"messages":[]}'), 'x')).toBeNull();
    expect(replaceModel(Buffer.from('{"model":5}'), 'x')).toBeNull();
    expect(replaceModel(Buffer.from('{"model":"a","model":"a"}'), 'x')).toBeNull();
    expect(replaceModel(Buffer.from('{"nested":{"model":"a"}}'), 'x')).toBeNull();
    expect(replaceModel(Buffer.from('[{"model":"a"}]'), 'x')).toBeNull();
    expect(replaceModel(Buffer.from('{"model":"a",'), 'x')).toBeNull();
  });

  it('parseBody gives the object of a JSON object body and null for anything else', () => {
    expect(parseBody(Buffer.from('{"model":"a"}'))).toEqual({ model: 'a' });
    expect(parseBody(Buffer.from('[1]'))).toBeNull();
    expect(parseBody(Buffer.from('not json'))).toBeNull();
    expect(parseBody(Buffer.alloc(0))).toBeNull();
  });

  it('hasThinkingBlock is true for a thinking or redacted_thinking block in any message and false for text only', () => {
    const turn = (blocks) => ({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: blocks }] });
    expect(hasThinkingBlock(turn([{ type: 'thinking', thinking: 't', signature: 's' }]))).toBe(true);
    expect(hasThinkingBlock(turn([{ type: 'redacted_thinking', data: 'd' }, { type: 'text', text: 'x' }]))).toBe(true);
    expect(hasThinkingBlock(turn([{ type: 'text', text: 'x' }]))).toBe(false);
    expect(hasThinkingBlock({ messages: [{ role: 'user', content: 'hi' }] })).toBe(false);
    expect(hasThinkingBlock({})).toBe(false);
  });
});

describe('fallback route: model mapping', () => {
  it('maps the id of each tier to the id of the same tier in the fallback profile', () => {
    const from = profileOf('acme-large', 'acme-large', 'acme-small');
    const to = profileOf('beta-large', 'beta-large', 'beta-small');
    expect(mapModel(from, to, 'acme-large')).toBe('beta-large');
    expect(mapModel(from, to, 'acme-small')).toBe('beta-small');
    expect(mapModel(from, to, 'unknown-model')).toBeNull();
  });

  it('a profile without a haiku tier uses its sonnet entry for haiku, so a sonnet id maps only when both give one target', () => {
    const from = profileOf('acme-large', 'acme-mid');
    expect(mapModel(from, profileOf('beta-large', 'beta-mid'), 'acme-mid')).toBe('beta-mid');
    expect(mapModel(from, profileOf('beta-large', 'beta-mid', 'beta-small'), 'acme-mid')).toBeNull();
  });

  it('an id that names two different target ids is ambiguous and maps to nothing', () => {
    const from = profileOf('x-id', 'x-id', 'y-id');
    const to = profileOf('p-id', 'q-id', 'r-id');
    expect(mapModel(from, to, 'x-id')).toBeNull();
    expect(mapModel(from, to, 'y-id')).toBe('r-id');
  });
});
