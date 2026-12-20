import { describe, expect, it } from 'vitest';
import { observerEnabled } from '../commands/observe.js';

describe('omc observe switch', () => {
  it('is off by default', () => {
    expect(observerEnabled({})).toBe(false);
  });

  it('turns on only when OMC_OBSERVER is exactly 1', () => {
    expect(observerEnabled({ OMC_OBSERVER: '1' })).toBe(true);
    expect(observerEnabled({ OMC_OBSERVER: '0' })).toBe(false);
    expect(observerEnabled({ OMC_OBSERVER: 'true' })).toBe(false);
  });
});
