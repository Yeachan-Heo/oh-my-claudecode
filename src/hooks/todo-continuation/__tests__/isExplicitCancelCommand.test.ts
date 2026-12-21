import { describe, it, expect } from 'vitest';
import { isExplicitCancelCommand } from '../index.js';

describe('isExplicitCancelCommand stop reason fields', () => {
  it('should match hyphenated and spaced cancel reasons', () => {
    expect(isExplicitCancelCommand({ stop_reason: 'user-cancel' })).toBe(true);
    expect(isExplicitCancelCommand({ stopReason: 'Cancel Force' })).toBe(true);
  });

  it('should read the reason field', () => {
    expect(isExplicitCancelCommand({ reason: 'cancel' })).toBe(true);
  });

  it('should fall through an empty stop_reason to stopReason', () => {
    expect(isExplicitCancelCommand({ stop_reason: '', stopReason: 'cancel' })).toBe(true);
  });

  it('should not throw on a numeric stop reason', () => {
    expect(isExplicitCancelCommand({ stop_reason: 1 as unknown as string })).toBe(false);
  });
});
