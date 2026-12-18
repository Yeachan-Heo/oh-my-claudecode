import { describe, it, expect } from 'vitest';
import {
  activeDirectives,
  directiveId,
  isDirectiveActive,
  resolveExpiry,
} from '../directive-lifecycle.js';
import type { UserDirective } from '../types.js';

const NOW = 1_000_000;

function directive(overrides: Partial<UserDirective> = {}): UserDirective {
  return {
    timestamp: 1_700_000_000_000,
    directive: 'Use pnpm',
    context: '',
    source: 'explicit',
    priority: 'normal',
    ...overrides,
  };
}

describe('resolveExpiry', () => {
  it.each([
    ['1s', 1_000],
    ['5m', 300_000],
    ['2h', 7_200_000],
    ['1d', 86_400_000],
  ])('turns ttl %s into an expiry relative to now', (ttl, offsetMs) => {
    expect(resolveExpiry(undefined, ttl, NOW)).toBe(NOW + offsetMs);
  });

  it.each(['3x', 'h', '0s', '1.5h', ' 1h', '1 h', '1hour'])('rejects ttl %j', (ttl) => {
    expect(() => resolveExpiry(undefined, ttl, NOW)).toThrow('invalid ttl');
  });

  it('keeps an absolute expiresAt', () => {
    expect(resolveExpiry(NOW + 5, undefined, NOW)).toBe(NOW + 5);
  });

  it('returns undefined when no expiry is given', () => {
    expect(resolveExpiry(undefined, undefined, NOW)).toBeUndefined();
  });

  it('rejects ttl and expiresAt together', () => {
    expect(() => resolveExpiry(NOW + 5, '1h', NOW)).toThrow();
  });
});

describe('isDirectiveActive and activeDirectives', () => {
  it('treats a directive without expiry as active', () => {
    expect(isDirectiveActive(directive(), NOW)).toBe(true);
  });

  it('is active before expiresAt and inactive at or after it', () => {
    const d = directive({ expiresAt: NOW });
    expect(isDirectiveActive(d, NOW - 1)).toBe(true);
    expect(isDirectiveActive(d, NOW)).toBe(false);
    expect(isDirectiveActive(d, NOW + 1)).toBe(false);
  });

  it('filters out expired directives and keeps order', () => {
    const kept = directive({ directive: 'kept' });
    const expired = directive({ directive: 'expired', expiresAt: NOW - 1 });
    expect(activeDirectives([expired, kept], NOW)).toEqual([kept]);
  });
});

describe('directiveId', () => {
  it('returns the stored id when the entry has one', () => {
    expect(directiveId(directive({ id: 'dir-abcdef12' }))).toBe('dir-abcdef12');
  });

  it('derives a stable dir- id for an entry without one', () => {
    const legacy = directive();
    const first = directiveId(legacy);
    expect(first).toMatch(/^dir-[0-9a-f]{8}$/);
    expect(directiveId({ ...legacy })).toBe(first);
  });

  it('derives different ids for different text', () => {
    expect(directiveId(directive({ directive: 'Use pnpm' }))).not.toBe(
      directiveId(directive({ directive: 'Use npm' })),
    );
  });
});
