import { describe, expect, it } from 'vitest';
import { sum } from './sum';

// Fixture for the manual check of the test-audit skill: the first two tests
// duplicate each other (one is C), and the last one cannot fail (D).
describe('sum', () => {
  it('adds the values', () => {
    expect(sum([1, 2])).toBe(3);
  });

  it('adds two values', () => {
    expect(sum([1, 2])).toBe(3);
  });

  it('exports a function', () => {
    expect(typeof sum).toBe('function');
  });
});
