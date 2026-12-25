/**
 * OMC_JEV_PROFILE on the TypeScript channel: the contents of each profile and
 * the rules that hold for every profile. The same profile and OMC_JEV pairs run
 * through the script channel in src/__tests__/jev-resolve-script.test.mjs.
 */

import { describe, expect, it } from 'vitest';

import { parseJevConfig, pointState } from '../config.js';
import {
  JEV_POINT_NAMES,
  JEV_POINTS,
  JEV_PROFILE_NAMES,
  NAMED_ONLY_POINTS,
  profilePoints,
} from '../../../../scripts/lib/jev-points.mjs';

/** The log directory is named so that no state directory is read. */
const LOG_DIR = '/nonexistent-jev-profile-logs';

/** The sets the profiles must hold: evidenced is the one opt-in-evidenced point; all-shadow is every point but the named-only and the retired ones. */
const EVIDENCED = ['learner-extraction'];
const ALL_SHADOW = [
  'loop-continuation',
  'skill-trigger',
  'model-routing',
  'context-pruning',
  'ralph-verdict',
  'task-size',
  'learner-extraction',
  'slop-warning',
  'simplifier-trigger',
  'content-rule-judge',
];

/** The configuration of one environment; the key is set unless the environment overrides it. */
function configFor(values: Record<string, string | undefined>) {
  return parseJevConfig({ TYPESAFE_API_KEY: 'test-key', OMC_JEV_LOG_DIR: LOG_DIR, ...values } as NodeJS.ProcessEnv);
}

/** The state of every registered point under one environment. */
function statesOf(values: Record<string, string | undefined>): Record<string, string> {
  const config = configFor(values);
  return Object.fromEntries(JEV_POINT_NAMES.map((name) => [name, pointState(name, config)]));
}

/** The state every point has when it is the profile's shadow set and nothing else. */
function expectedStates(opted: string[], state: string): Record<string, string> {
  return Object.fromEntries(JEV_POINT_NAMES.map((name) => [name, opted.includes(name) ? state : 'off']));
}

describe('OMC_JEV_PROFILE contents', () => {
  it('names the two profiles', () => {
    expect(JEV_PROFILE_NAMES).toEqual(['evidenced', 'all-shadow']);
  });

  it('evidenced opts in the opt-in-evidenced point, in shadow', () => {
    expect(profilePoints('evidenced')).toEqual(EVIDENCED);
    expect(statesOf({ OMC_JEV_PROFILE: 'evidenced' })).toEqual(expectedStates(EVIDENCED, 'shadow'));
  });

  it('all-shadow opts in every point but the named-only and the retired ones, in shadow', () => {
    expect(profilePoints('all-shadow')).toEqual(ALL_SHADOW);
    expect(statesOf({ OMC_JEV_PROFILE: 'all-shadow' })).toEqual(expectedStates(ALL_SHADOW, 'shadow'));
  });

  it('no profile names a named-only point or a retired point', () => {
    for (const profile of JEV_PROFILE_NAMES) {
      for (const name of profilePoints(profile) ?? []) {
        expect(NAMED_ONLY_POINTS, `${profile} ${name}`).not.toContain(name);
        expect(JEV_POINTS[name].status, `${profile} ${name}`).not.toBe('retired');
      }
    }
  });

  it('no profile alone gives a point the active state', () => {
    for (const profile of JEV_PROFILE_NAMES) {
      expect(Object.values(statesOf({ OMC_JEV_PROFILE: profile })), profile).not.toContain('active');
    }
  });

  it('a name that is not a profile has no points', () => {
    for (const name of ['minimal', 'off', 'Evidenced', 'all', 'constructor']) {
      expect(profilePoints(name), name).toBeUndefined();
    }
  });
});

describe('OMC_JEV_PROFILE with the key and with OMC_JEV', () => {
  it('still needs the key or a literal loopback endpoint: a profile with neither enables nothing', () => {
    expect(statesOf({ TYPESAFE_API_KEY: undefined, OMC_JEV_PROFILE: 'all-shadow' })).toEqual(expectedStates([], 'shadow'));
    expect(statesOf({ TYPESAFE_API_KEY: undefined, OMC_JEV_ENDPOINT: 'http://localhost:9/v1/systemone', OMC_JEV_PROFILE: 'all-shadow' })).toEqual(expectedStates([], 'shadow'));
  });

  it('a literal loopback endpoint needs no key: the profile opts its points in, in shadow, and never active', () => {
    const loopback = { TYPESAFE_API_KEY: undefined, OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone' };
    expect(statesOf({ ...loopback, OMC_JEV_PROFILE: 'all-shadow' })).toEqual(expectedStates(ALL_SHADOW, 'shadow'));
    expect(statesOf({ ...loopback, OMC_JEV_PROFILE: 'evidenced' })).toEqual(expectedStates(EVIDENCED, 'shadow'));
  });

  it('OMC_JEV=off turns every point off, profile or not', () => {
    expect(new Set(Object.values(statesOf({ OMC_JEV_PROFILE: 'all-shadow', OMC_JEV: 'off' })))).toEqual(new Set(['off']));
  });

  it('an OMC_JEV entry turns one profile point off', () => {
    expect(statesOf({ OMC_JEV_PROFILE: 'evidenced', OMC_JEV: 'learner-extraction:off' })['learner-extraction']).toBe('off');
  });

  it('an OMC_JEV entry makes one profile point active', () => {
    expect(statesOf({ OMC_JEV_PROFILE: 'all-shadow', OMC_JEV: 'task-size:active' })['task-size']).toBe('active');
  });

  it('all:active makes every profile point active, but no named-only point', () => {
    const states = statesOf({ OMC_JEV_PROFILE: 'all-shadow', OMC_JEV: 'all:active' });
    for (const name of ALL_SHADOW) expect(states[name], name).toBe('active');
    for (const name of NAMED_ONLY_POINTS) expect(states[name], name).toBe('off');
  });

  it('an OMC_JEV name outside the profile adds that point and leaves the profile as it is', () => {
    const states = statesOf({ OMC_JEV_PROFILE: 'evidenced', OMC_JEV: 'task-size' });
    expect(states['learner-extraction']).toBe('shadow');
    expect(states['task-size']).toBe('shadow');
    // intent is retired (#5039): the profile does not list it and an OMC_JEV entry does not add it.
    expect(states.intent).toBe('off');
  });
});

describe('OMC_JEV_PROFILE unset, empty and unknown', () => {
  it('unset: no profile and no point, as before the variable existed', () => {
    const config = configFor({});
    expect(config.profile).toBeNull();
    expect(config.profileKnown).toBe(false);
    expect(new Set(Object.values(statesOf({})))).toEqual(new Set(['off']));
  });

  it.each(['', '   '])('empty or blank (%j) is the same as unset', (value) => {
    expect(configFor({ OMC_JEV_PROFILE: value }).profile).toBeNull();
    expect(statesOf({ OMC_JEV_PROFILE: value })).toEqual(statesOf({}));
  });

  it.each(['minimal', 'off', 'Evidenced', 'all', ' all-shadow-x '])('unknown %j adds no points and is reported as unknown', (value) => {
    const config = configFor({ OMC_JEV_PROFILE: value });
    expect(config.profile).toBe(value.trim());
    expect(config.profileKnown).toBe(false);
    expect(statesOf({ OMC_JEV_PROFILE: value })).toEqual(statesOf({}));
  });

  it('a known profile is reported as known, with the value trimmed', () => {
    expect(configFor({ OMC_JEV_PROFILE: ' evidenced ' })).toMatchObject({ profile: 'evidenced', profileKnown: true });
  });
});
