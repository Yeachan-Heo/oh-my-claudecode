import { describe, it, expect } from 'vitest';
import {
  activeDirectives,
  directiveId,
  isDirectiveActive,
  resolveExpiry,
} from '../directive-lifecycle.js';
import { addDirective, formatDirectivesForContext } from '../directive-detector.js';
import { formatContextSummary } from '../formatter.js';
import { SCHEMA_VERSION } from '../constants.js';
import type { ProjectMemory, UserDirective } from '../types.js';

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

function memoryWith(userDirectives: UserDirective[]): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: NOW,
    projectRoot: '/test',
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives,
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

  // Fails before the fix: 100000000d is 8.64e15 ms, a safe integer that Date cannot represent.
  it('rejects a ttl that runs past the last representable date', () => {
    expect(() => resolveExpiry(undefined, '100000000d', NOW)).toThrow('invalid ttl');
  });

  // Fails before the fix: 9e15 is a safe integer after NOW, so it was accepted.
  it('rejects an expiresAt past the last representable date', () => {
    expect(() => resolveExpiry(9_000_000_000_000_000, undefined, NOW)).toThrow('invalid expiresAt');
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

  // Fails before the fix: null and NaN compared with now gave false, so these entries counted as expired.
  it('never expires an entry whose expiresAt is not a finite number', () => {
    for (const expiresAt of [null, '2020-01-01T00:00:00.000Z', NaN]) {
      expect(isDirectiveActive(directive({ expiresAt: expiresAt as unknown as number }), NOW)).toBe(true);
    }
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

describe('addDirective lifecycle', () => {
  it('gives a new directive an id and keeps its expiry', () => {
    const [added] = addDirective([], directive({ expiresAt: NOW + 10 }), NOW);
    expect(added.id).toMatch(/^dir-[0-9a-f]{8}$/);
    expect(added.expiresAt).toBe(NOW + 10);
  });

  it('accepts again a directive whose earlier copy has expired', () => {
    const expired = directive({ expiresAt: NOW - 1 });
    const result = addDirective([expired], directive({ timestamp: NOW }), NOW);
    expect(result).toHaveLength(1);
    expect(result[0].expiresAt).toBeUndefined();
    expect(isDirectiveActive(result[0], NOW)).toBe(true);
  });

  it('drops expired entries before applying the limit of 20', () => {
    const active = Array.from({ length: 19 }, (_, i) => directive({ directive: `active ${i}`, timestamp: i }));
    const expired = directive({ directive: 'expired', priority: 'high', timestamp: NOW + 1, expiresAt: NOW - 1 });
    const result = addDirective([...active, expired], directive({ directive: 'new', timestamp: NOW }), NOW);
    expect(result).toHaveLength(20);
    expect(result.every((d) => isDirectiveActive(d, NOW))).toBe(true);
    expect(result.some((d) => d.directive === 'new')).toBe(true);
  });
});

describe('summary and context output skip expired directives', () => {
  it('omits an expired directive from the summary', () => {
    const summary = formatContextSummary(
      memoryWith([
        directive({ directive: 'gone entry', expiresAt: NOW - 1, priority: 'high' }),
        directive({ directive: 'kept entry' }),
      ]),
      { now: NOW },
    );
    expect(summary).toContain('kept entry');
    expect(summary).not.toContain('gone entry');
  });

  it('writes no directives section when every directive has expired', () => {
    const summary = formatContextSummary(
      memoryWith([directive({ directive: 'gone entry', expiresAt: NOW - 1 })]),
      { now: NOW },
    );
    expect(summary).not.toContain('[Directives]');
  });

  it('formats no context block when every directive has expired', () => {
    expect(formatDirectivesForContext([directive({ expiresAt: NOW - 1 })], NOW)).toBe('');
  });
});
