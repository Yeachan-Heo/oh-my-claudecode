/**
 * OMC_JEV entries on the TypeScript channel. Two readings, switched by OMC_JEV_SESSION_STRICT=1 (the switch of the session launcher):
 * - released (default): only the exact value `off` is the master switch, an entry with another suffix is a plain entry, and an
 *   activation an earlier entry set stays;
 * - strict: the master switch ignores case, an entry takes only the modifiers active, shadow and off, and a later entry of a name
 *   replaces the activation an earlier one set.
 * The active, shadow and off modifiers ignore case in both readings.
 */

import { describe, expect, it } from 'vitest';

import { parseJevCore, pointState } from '../config.js';

const STRICT = { OMC_JEV_SESSION_STRICT: '1' };
/** The two readings: the released one (no switch) and the strict one. */
const READINGS: Record<string, string>[] = [{}, STRICT];

/** The state of one point under one OMC_JEV value; the key is set so that the master gate is the only switch. */
function stateOf(point: string, omcJev: string, extra: Record<string, string> = {}): string {
  return pointState(point, parseJevCore({ TYPESAFE_API_KEY: 'test-key', OMC_JEV: omcJev, ...extra } as NodeJS.ProcessEnv));
}

describe('OMC_JEV=off: the master switch is the exact value by default, and ignores case with OMC_JEV_SESSION_STRICT=1', () => {
  it.each(['OFF', 'Off'])('released: OMC_JEV=%s is no master switch, so the profile point stays in shadow', (value) => {
    expect(parseJevCore({ TYPESAFE_API_KEY: 'test-key', OMC_JEV: value, OMC_JEV_PROFILE: 'all-shadow' } as NodeJS.ProcessEnv).masterOff).toBe(false);
    expect(stateOf('simplifier-trigger', value, { OMC_JEV_PROFILE: 'all-shadow' })).toBe('shadow');
  });

  it.each(['OFF', 'Off'])('strict: OMC_JEV=%s is the master switch and withdraws the profile points', (value) => {
    const extra = { OMC_JEV_PROFILE: 'all-shadow', ...STRICT };
    expect(parseJevCore({ TYPESAFE_API_KEY: 'test-key', OMC_JEV: value, ...extra } as NodeJS.ProcessEnv).masterOff).toBe(true);
    expect(stateOf('simplifier-trigger', value, extra)).toBe('off');
  });
});

describe('an OMC_JEV entry takes only the modifiers active, shadow and off with OMC_JEV_SESSION_STRICT=1', () => {
  it.each(['context-pruning:disabled', 'context-pruning:false', 'context-pruning:on'])('released: %s is a plain entry, so the point is in shadow', (value) => {
    expect(stateOf('context-pruning', value)).toBe('shadow');
  });

  it.each(['context-pruning:disabled', 'context-pruning:false', 'context-pruning:on'])('strict: %s is ignored, so the point stays off', (value) => {
    expect(stateOf('context-pruning', value, STRICT)).toBe('off');
  });

  it('released: all:false opts the points in, as shadow', () => {
    expect(stateOf('context-pruning', 'all:false')).toBe('shadow');
  });

  it('strict: all:false is ignored, so the wildcard does not opt the points in', () => {
    expect(stateOf('context-pruning', 'all:false', STRICT)).toBe('off');
  });

  it.each(READINGS)('the active and shadow modifiers ignore case in both readings (%j)', (extra) => {
    expect(stateOf('context-pruning', 'context-pruning:Active', extra)).toBe('active');
    expect(stateOf('context-pruning', 'context-pruning:SHADOW', extra)).toBe('shadow');
  });
});

describe('a later OMC_JEV entry of a name replaces the activation an earlier one set', () => {
  it.each([
    ['all:active,all:shadow', 'active', 'shadow'],
    ['all:active,all', 'active', 'shadow'],
    ['context-pruning:active,context-pruning', 'active', 'shadow'],
    ['context-pruning:active,context-pruning:shadow,context-pruning', 'active', 'shadow'],
  ])('OMC_JEV=%s: context-pruning is %s as released and %s with OMC_JEV_SESSION_STRICT=1', (omcJev, released, strict) => {
    expect(stateOf('context-pruning', omcJev)).toBe(released);
    expect(stateOf('context-pruning', omcJev, STRICT)).toBe(strict);
  });

  it.each(READINGS)('an active entry that comes last still activates in both readings (%j)', (extra) => {
    expect(stateOf('context-pruning', 'all:shadow,all:active', extra)).toBe('active');
    expect(stateOf('context-pruning', 'context-pruning:shadow,context-pruning:active', extra)).toBe('active');
  });
});

describe('OMC_JEV=compaction:active: the removed compaction point is an unknown name, so no point of the registry turns on', () => {
  it.each(['context-pruning', 'model-routing', 'ralph-verdict', 'simplifier-trigger', 'loop-continuation'])('keeps %s off', (point) => {
    expect(stateOf(point, 'compaction:active')).toBe('off');
  });
});
