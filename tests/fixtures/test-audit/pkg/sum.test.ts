import { describe, expect, it } from 'vitest';
import { sum } from './sum';

// Fixture for the manual check of the test-audit skill. The first two tests
// duplicate each other (expected rating C). The last one only checks that sum
// is a function, so it cannot catch a wrong sum (expected rating F).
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
