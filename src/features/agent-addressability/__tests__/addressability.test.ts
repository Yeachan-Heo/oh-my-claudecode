/**
 * Agent short id tests.
 */

import { describe, it, expect } from 'vitest';
import { shortId } from '../index.js';

describe('shortId', () => {
  it('returns the first 7 characters of a long id', () => {
    expect(shortId('ae1e2be26cb41fc74')).toBe('ae1e2be');
    expect(shortId('ae1e2be26cb41fc74')).toHaveLength(7);
  });

  it('returns ids shorter than the default length unchanged', () => {
    expect(shortId('abc')).toBe('abc');
  });

  it('returns an empty string for empty input', () => {
    expect(shortId('')).toBe('');
  });
});
