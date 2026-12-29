import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { contentHash } from '../features/semantic-index/indexer.js';

describe('semantic index content hash includes the masking version', () => {
  it('differs from the plain sha256 of the text, so a file indexed before a masking change is indexed again', () => {
    const text = 'const key = "abc";\n';
    expect(contentHash(text)).not.toBe(createHash('sha256').update(text).digest('hex'));
  });
});
