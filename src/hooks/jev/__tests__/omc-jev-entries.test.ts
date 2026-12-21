/**
 * OMC_JEV entries on the TypeScript channel: the master switch ignores case, an entry takes only the
 * modifiers active, shadow and off, and a later entry of a name replaces the activation an earlier one set.
 */

import { describe, expect, it } from 'vitest';

import { parseJevCore, pointState } from '../config.js';

/** The state of one point under one OMC_JEV value; the key is set so that the master gate is the only switch. */
function stateOf(point: string, omcJev: string, extra: Record<string, string> = {}): string {
  return pointState(point, parseJevCore({ TYPESAFE_API_KEY: 'test-key', OMC_JEV: omcJev, ...extra } as NodeJS.ProcessEnv));
}

describe('OMC_JEV=off ignores case, also next to a profile', () => {
  it.each(['OFF', 'Off'])('OMC_JEV=%s withdraws the profile points', (value) => {
    expect(parseJevCore({ TYPESAFE_API_KEY: 'test-key', OMC_JEV: value, OMC_JEV_PROFILE: 'evidenced' } as NodeJS.ProcessEnv).masterOff).toBe(true);
    expect(stateOf('learner-extraction', value, { OMC_JEV_PROFILE: 'evidenced' })).toBe('off');
  });
});

describe('an OMC_JEV entry takes only the modifiers active, shadow and off', () => {
  it.each(['task-size:disabled', 'task-size:false', 'task-size:on'])('%s is ignored, so the point stays off', (value) => {
    expect(stateOf('task-size', value)).toBe('off');
  });

  it('all:false is ignored, so the wildcard does not opt the points in', () => {
    expect(stateOf('task-size', 'all:false')).toBe('off');
  });

  it('the active and shadow modifiers ignore case, as off already does', () => {
    expect(stateOf('task-size', 'task-size:Active')).toBe('active');
    expect(stateOf('task-size', 'task-size:SHADOW')).toBe('shadow');
  });
});

describe('a later OMC_JEV entry of a name replaces the activation an earlier one set', () => {
  it.each([
    ['all:active,all:shadow', 'shadow'],
    ['all:active,all', 'shadow'],
    ['task-size:active,task-size', 'shadow'],
    ['task-size:active,task-size:shadow,task-size', 'shadow'],
  ])('OMC_JEV=%s leaves task-size in %s', (omcJev, want) => {
    expect(stateOf('task-size', omcJev)).toBe(want);
  });

  it('an active entry that comes last still activates', () => {
    expect(stateOf('task-size', 'all:shadow,all:active')).toBe('active');
    expect(stateOf('task-size', 'task-size:shadow,task-size:active')).toBe('active');
  });
});
