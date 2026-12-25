/* global console, Headers, process, setTimeout */
/**
 * Tests for scripts/jev-resolve.mjs (script-side judgment channel, ticket 15).
 *
 * .mjs so vitest picks it up without tsc typechecking the untyped script.
 * Covers: env-parse tri-state parity with the TS config contract, config
 * gates (zero fetch when off), bounded fetch + validated response, degrade
 * path (HTTP error -> degraded, log jev:null), and the end-to-end channel:
 * a real child process (node scripts/jev-resolve.mjs) fed one JSON request
 * on stdin against a stub endpoint, reading one JSON result on stdout.
 */

import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { boundExcerpts, parseJevEnv, pointExcerptChars, readRequestFile, resolveExcerptChars, resolveJevTimeoutMs, resolveRequest, serializeQuestions, validateJevResponse } from '../../scripts/jev-resolve.mjs';
import { namedLauncherMode, resolveLauncherMode } from '../../scripts/jev-session.mjs';
import { isJevShadowOptedIn, jevModeFor, mayRequestJev } from '../../scripts/lib/jev-shadow.mjs';
import { parseJevConfig, pointState } from '../hooks/jev/config.ts';
import { JEV_POINT_NAMES } from '../../scripts/lib/jev-points.mjs';

const root = join(fileURLToPath(import.meta.url), '..', '..', '..');
const NODE = process.execPath;
const SCRIPT = join(root, 'scripts', 'jev-resolve.mjs');

const tmp = mkdtempSync(join(tmpdir(), 'jev-resolve-test-'));
const afterHooks = [];
function onExit(fn) { afterHooks.push(fn); }
onExit(() => rmSync(tmp, { recursive: true, force: true }));
afterAll(async () => { for (const fn of afterHooks.reverse()) await fn(); });

const QUESTIONS = { route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } } };

function baseEnv(overrides = {}) {
  return {
    TYPESAFE_API_KEY: 'test-key',
    OMC_JEV: 'model-routing',
    OMC_JEV_LOG_DIR: tmp,
    ...overrides,
  };
}

// OMC_JEV_SESSION_STRICT=1: the stricter reading of OMC_JEV in every channel. The tables below run under both readings where they agree.
const STRICT = { OMC_JEV_SESSION_STRICT: '1' };

describe('resolveJevTimeoutMs', () => {
  it.each(['1e3', '1.5', '2000ms', ' 2000 ', '01', '9007199254740993'])(
    'falls back before adding the active parent buffer for malformed values (%s)',
    value => {
      const env = { OMC_JEV_TIMEOUT_MS: value };
      expect(resolveJevTimeoutMs(env)).toBe(2000);
      expect(resolveJevTimeoutMs(env, 500)).toBe(2500);
    },
  );

  it('accepts a canonical timeout and keeps the buffered deadline inside the Node timer range', () => {
    expect(resolveJevTimeoutMs({ OMC_JEV_TIMEOUT_MS: '2500' })).toBe(2500);
    expect(resolveJevTimeoutMs(
      { OMC_JEV_TIMEOUT_MS: '2147483647' },
      500,
    )).toBe(2_147_483_647);
  });
});

describe('parseJevEnv tri-state parity', () => {
  it('off when the key is absent even with OMC_JEV set', () => {
    expect(parseJevEnv('model-routing', { OMC_JEV: 'model-routing' })).toBe('off');
  });

  it('off when the key is set and OMC_JEV is unset', () => {
    expect(parseJevEnv('model-routing', { TYPESAFE_API_KEY: 'k' })).toBe('off');
  });

  it('off when OMC_JEV=off', () => {
    expect(parseJevEnv('model-routing', { TYPESAFE_API_KEY: 'k', OMC_JEV: 'off' })).toBe('off');
  });

  it.each([
    ['OFF', 'shadow'],
    ['Off', 'shadow'],
    [' off ', 'off'],
  ])('released: OMC_JEV=%j is the master switch only when it is exactly off; the profile point is %s', (value, want) => {
    const env = { TYPESAFE_API_KEY: 'k', OMC_JEV: value, OMC_JEV_PROFILE: 'all-shadow' };
    expect(parseJevEnv('model-routing', env)).toBe(want);
    expect(pointState('model-routing', parseJevConfig(env))).toBe(want);
    expect(isJevShadowOptedIn('model-routing', env)).toBe(want !== 'off');
  });

  it.each(['OFF', 'Off', ' off '])('strict: OMC_JEV=%j withdraws the profile points, as in the TS config', (value) => {
    const env = { TYPESAFE_API_KEY: 'k', OMC_JEV: value, OMC_JEV_PROFILE: 'all-shadow', ...STRICT };
    expect(parseJevEnv('model-routing', env)).toBe('off');
    expect(pointState('model-routing', parseJevConfig(env))).toBe('off');
    expect(isJevShadowOptedIn('model-routing', env)).toBe(false);
  });

  it.each([
    [{ OMC_JEV: 'off' }, false],
    [{ OMC_JEV: 'OFF' }, true],
    [{ OMC_JEV: 'OFF', OMC_JEV_PROFILE: 'all-shadow' }, true],
    [{ OMC_JEV: 'OFF', ...STRICT }, false],
    [{ OMC_JEV: ' Off ', ...STRICT }, false],
    [{ OMC_JEV: 'OFF', OMC_JEV_PROFILE: 'all-shadow', ...STRICT }, false],
    [{ OMC_JEV: 'model-routing', ...STRICT }, true],
  ])('mayRequestJev (jev-shadow) for %j: %s', (extra, want) => {
    expect(mayRequestJev({ TYPESAFE_API_KEY: 'test-key', ...extra })).toBe(want);
  });

  it('the session launcher reads OMC_JEV=OFF as off only with OMC_JEV_SESSION_STRICT=1; released, OFF is a named entry', () => {
    expect(resolveLauncherMode({}, { OMC_JEV: 'OFF' })).toBe('shadow');
    expect(resolveLauncherMode({}, { OMC_JEV: 'OFF', ...STRICT })).toBe('off');
  });

  it('shadow for a listed point, off for an unlisted one', () => {
    expect(parseJevEnv('model-routing', baseEnv())).toBe('shadow');
    expect(parseJevEnv('delegation', baseEnv())).toBe('off');
  });

  it('active for point:active, all, and all:active', () => {
    expect(parseJevEnv('model-routing', baseEnv({ OMC_JEV: 'model-routing:active' }))).toBe('active');
    expect(parseJevEnv('model-routing', baseEnv({ OMC_JEV: 'all' }))).toBe('shadow');
    expect(parseJevEnv('model-routing', baseEnv({ OMC_JEV: 'all:active' }))).toBe('active');
  });

  it.each([
    ['released', {}],
    ['strict', STRICT],
  ])('point:off turns one point off under all, all:active and its own earlier entries; a later non-off entry turns it back on (%s)', (_reading, extra) => {
    const cases = [
      ['model-routing:off', 'off'],
      ['all,model-routing:off', 'off'],
      ['all:active,model-routing:off', 'off'],
      ['model-routing:off,all:active', 'off'],
      ['model-routing:active,model-routing:off', 'off'],
      ['model-routing:off,model-routing:active', 'active'],
      ['model-routing:off,model-routing', 'shadow'],
      ['all:active,model-routing: off', 'off'],
      ['all:active,model-routing:OFF', 'off'],
      ['all:active,model-routing:off,model-routing:active', 'active'],
      ['all:off', 'off'],
      ['all:active,all:off', 'off'],
      ['all:active,all:off,model-routing', 'shadow'],
    ];
    for (const [value, expected] of cases) {
      const env = baseEnv({ OMC_JEV: value, ...extra });
      expect(parseJevEnv('model-routing', env), value).toBe(expected);
      expect(pointState('model-routing', parseJevConfig(env)), value).toBe(expected);
      // delegation is named-only: its state matches the TS config as well.
      expect(parseJevEnv('delegation', env), value).toBe(pointState('delegation', parseJevConfig(env)));
    }
    expect(parseJevEnv('model-routing', baseEnv({ OMC_JEV: 'all:active,delegation:off', ...extra }))).toBe('active');
    // Plan mode never turns an off point back on.
    const planEnv = baseEnv({ OMC_JEV: 'all:active,model-routing:off', OMC_JEV_PLAN_MODE: 'shadow', ...extra });
    expect(parseJevEnv('model-routing', planEnv, 'plan')).toBe('off');
    const planActive = baseEnv({ OMC_JEV: 'all:active,delegation:off', OMC_JEV_PLAN_MODE: 'shadow', ...extra });
    expect(parseJevEnv('model-routing', planActive, 'plan')).toBe('shadow');
  });

  it('a bare entry after point:active keeps the activation as released and clears it with OMC_JEV_SESSION_STRICT=1', () => {
    const env = baseEnv({ OMC_JEV: 'model-routing:active,model-routing' });
    expect(parseJevEnv('model-routing', env)).toBe('active');
    expect(pointState('model-routing', parseJevConfig(env))).toBe('active');
    const strict = baseEnv({ OMC_JEV: 'model-routing:active,model-routing', ...STRICT });
    expect(parseJevEnv('model-routing', strict)).toBe('shadow');
    expect(pointState('model-routing', parseJevConfig(strict))).toBe('shadow');
  });

  it.each([
    ['released', {}],
    ['strict', STRICT],
  ])('named-only compaction: all and all:active leave it off; only its own entry enables it, in its own mode (%s)', (_reading, extra) => {
    const cases = [
      ['all', 'off'],
      ['all:active', 'off'],
      ['all:active,compaction', 'shadow'],
      ['all,compaction:active', 'active'],
      ['compaction', 'shadow'],
      ['compaction:active', 'active'],
      ['compaction:off', 'off'],
      ['compaction:active,compaction:off', 'off'],
      ['model-routing:active', 'off'],
    ];
    for (const [value, expected] of cases) {
      const env = baseEnv({ OMC_JEV: value, ...extra });
      expect(parseJevEnv('compaction', env), value).toBe(expected);
      expect(pointState('compaction', parseJevConfig(env)), value).toBe(expected);
      // Every other point keeps the `all` semantics.
      expect(parseJevEnv('model-routing', env), value).toBe(pointState('model-routing', parseJevConfig(env)));
    }
  });
});

describe('entry modifiers: the script channel reads them as the TS config does', () => {
  it.each([
    'model-routing:Active',
    'model-routing:SHADOW',
    'model-routing:disabled',
    'model-routing:',
    'all:false',
    'all:',
    'all:active,model-routing:disabled',
    'all:active,all:disabled',
    'model-routing:active,model-routing',
    'OFF,all:active',
    'all:active,all',
    'all:active,all:shadow',
    'all:shadow,all:active',
  ])('OMC_JEV=%j matches the TS config for every point, in both readings', (value) => {
    for (const extra of [{}, STRICT]) {
      const env = { TYPESAFE_API_KEY: 'test-key', OMC_JEV: value, ...extra };
      for (const point of ['model-routing', 'delegation', 'session-routing', 'compaction']) {
        expect(parseJevEnv(point, env), `${value} ${point} ${JSON.stringify(extra)}`).toBe(pointState(point, parseJevConfig(env)));
      }
    }
  });

  it.each([
    ['model-routing:disabled', 'shadow', 'off'],
    ['all:false', 'shadow', 'off'],
    ['model-routing:Active', 'active', 'active'],
    ['model-routing: active', 'shadow', 'active'],
    ['model-routing:active,model-routing', 'active', 'shadow'],
    ['all:active,all', 'active', 'shadow'],
    ['all:active,all:shadow', 'active', 'shadow'],
  ])('OMC_JEV=%j gives model-routing %s as released and %s with OMC_JEV_SESSION_STRICT=1, in both channels', (value, released, strict) => {
    const env = { TYPESAFE_API_KEY: 'test-key', OMC_JEV: value };
    expect(parseJevEnv('model-routing', env)).toBe(released);
    expect(pointState('model-routing', parseJevConfig(env))).toBe(released);
    const strictEnv = { ...env, ...STRICT };
    expect(parseJevEnv('model-routing', strictEnv)).toBe(strict);
    expect(pointState('model-routing', parseJevConfig(strictEnv))).toBe(strict);
  });
});

describe('session launcher: namedLauncherMode reads the modifiers as parseJevCore does', () => {
  it.each([
    ['session-routing', 'shadow'],
    ['session-routing:active', 'active'],
    ['session-routing:Active', 'active'],
    ['session-routing:SHADOW', 'shadow'],
    ['session-routing:off', 'off'],
    ['session-routing:OFF', 'off'],
    ['session-routing:abc', 'shadow'],
    ['session-routing:', 'shadow'],
    ['session-routing:active,session-routing:abc', 'shadow'],
    ['session-routing: active', 'shadow'],
    ['session-routing:active,session-routing:off', 'off'],
    ['session-routing:off,session-routing:active', 'active'],
    ['session-routing:active,session-routing', 'shadow'],
    ['model-routing:active', undefined],
  ])('released: OMC_JEV=%j gives mode %s', (omcJev, want) => {
    expect(namedLauncherMode({ OMC_JEV: omcJev })).toBe(want);
  });

  it.each([
    ['session-routing:abc', undefined],
    ['session-routing:', undefined],
    ['session-routing:active,session-routing:abc', 'active'],
    ['session-routing: active', 'active'],
    ['session-routing:Active', 'active'],
  ])('strict: OMC_JEV=%j gives mode %s', (omcJev, want) => {
    expect(namedLauncherMode({ OMC_JEV: omcJev, ...STRICT })).toBe(want);
  });

  it.each([
    [{ OMC_JEV: 'session-routing:abc', OMC_JEV_SESSION_MODE: 'active' }, 'active'],
    [{ OMC_JEV: 'session-routing:abc' }, 'shadow'],
    [{ OMC_JEV: 'session-routing:off' }, 'off'],
    [{ OMC_JEV: 'session-routing:abc', OMC_JEV_SESSION_MODE: 'shadow' }, 'shadow'],
  ])('resolveLauncherMode(%j) gives %s', (env, want) => {
    expect(resolveLauncherMode({}, env)).toBe(want);
  });

  it.each([
    [{ OMC_JEV: 'session-routing:active,session-routing:abc' }, 'shadow'],
    [{ OMC_JEV: 'session-routing:active,session-routing:abc', ...STRICT }, 'active'],
  ])('resolveLauncherMode(%j) gives %s: the bad suffix is a shadow entry as released, ignored with the strict switch', (env, want) => {
    expect(resolveLauncherMode({}, env)).toBe(want);
  });
});

describe('point:shadow: a named shadow entry wins over all:active; the last entry of the name decides', () => {
  const env = (omcJev, extra = {}) => ({ OMC_JEV: omcJev, TYPESAFE_API_KEY: 'test-key', ...extra });

  it.each([
    ['all:active,model-routing:shadow', { 'model-routing': 'shadow', delegation: 'off', 'session-routing': 'off', compaction: 'off' }],
    ['all:active,compaction:shadow', { 'model-routing': 'active', compaction: 'shadow' }],
    ['all:active,compaction:active', { 'model-routing': 'active', compaction: 'active' }],
    ['all:active,session-routing:active,delegation:off,model-routing:shadow', { 'model-routing': 'shadow', delegation: 'off', 'session-routing': 'active' }],
    ['all:active,delegation:off', { 'model-routing': 'active', delegation: 'off', 'session-routing': 'off' }],
    ['all:active', { 'model-routing': 'active', delegation: 'off', 'session-routing': 'off' }],
    ['all:active,model-routing:off', { 'model-routing': 'off', delegation: 'off', 'session-routing': 'off' }],
    ['all:active,session-routing:shadow', { 'model-routing': 'active', delegation: 'off', 'session-routing': 'shadow' }],
    ['all:active,model-routing,session-routing', { 'model-routing': 'active', delegation: 'off', 'session-routing': 'shadow' }],
    ['all:active,model-routing:abc', { 'model-routing': 'active', delegation: 'off' }],
    ['all:active,model-routing:shadow,model-routing:active', { 'model-routing': 'active' }],
    ['all:active,model-routing:shadow,model-routing:active,delegation:active,delegation:shadow', { 'model-routing': 'active', delegation: 'shadow', 'session-routing': 'off' }],
    ['all,delegation:active', { 'model-routing': 'shadow', delegation: 'active', 'session-routing': 'off' }],
    ['delegation,session-routing', { 'model-routing': 'off', delegation: 'shadow', 'session-routing': 'shadow' }],
    ['delegation:off,delegation:active', { delegation: 'active' }],
    ['delegation:active,delegation:off', { 'model-routing': 'off', delegation: 'off', 'session-routing': 'off' }],
    ['all:off', { 'model-routing': 'off', delegation: 'off', 'session-routing': 'off' }],
  ])('OMC_JEV=%s, in both readings', (omcJev, expected) => {
    for (const extra of [{}, STRICT]) {
      for (const [point, want] of Object.entries(expected)) {
        expect(parseJevEnv(point, env(omcJev, extra)), `${omcJev} ${point}`).toBe(want);
        expect(pointState(point, parseJevConfig(env(omcJev, extra))), `${omcJev} ${point}`).toBe(want);
        expect(jevModeFor(point, env(omcJev, extra)), `${omcJev} ${point}`).toBe(want);
        expect(isJevShadowOptedIn(point, env(omcJev, extra)), `${omcJev} ${point}`).toBe(want !== 'off');
      }
    }
  });

  it('plan mode: the shadow entry keeps its rule; OMC_JEV_PLAN_MODE=shadow and =off apply as before', () => {
    const planShadow = env('all:active,model-routing:shadow,session-routing:active', { OMC_JEV_PLAN_MODE: 'shadow' });
    for (const [point, want] of [['model-routing', 'shadow'], ['session-routing', 'shadow'], ['delegation', 'off']]) {
      expect(parseJevEnv(point, planShadow, 'plan'), point).toBe(want);
      expect(jevModeFor(point, planShadow, 'plan'), point).toBe(want);
      expect(isJevShadowOptedIn(point, planShadow, 'plan'), point).toBe(want !== 'off');
    }
    const planOff = env('all:active,model-routing:shadow,session-routing:active', { OMC_JEV_PLAN_MODE: 'off' });
    for (const [point, want] of [['model-routing', 'off'], ['session-routing', 'off'], ['delegation', 'off']]) {
      expect(parseJevEnv(point, planOff, 'plan'), point).toBe(want);
      expect(jevModeFor(point, planOff, 'plan'), point).toBe(want);
      expect(isJevShadowOptedIn(point, planOff, 'plan'), point).toBe(false);
    }
  });

  it('TS track: shadow wins over all:active; all:active, point:off and an opted-in point are unchanged', () => {
    const state = (omcJev, point) => pointState(point, parseJevConfig(env(omcJev)));
    expect(state('all:active,model-routing:shadow', 'model-routing')).toBe('shadow');
    expect(state('all:active,session-routing:active,model-routing:off,delegation:off,model-routing:off,model-routing:shadow', 'model-routing')).toBe('shadow');
    expect(state('all:active,model-routing:shadow,model-routing:off', 'model-routing')).toBe('off');
    expect(state('all:active,delegation:off', 'model-routing')).toBe('active');
    expect(state('all:active,delegation:off', 'delegation')).toBe('off');
    // delegation is named-only: `all:active` alone never turns it on.
    expect(state('all:active', 'delegation')).toBe('off');
    expect(state('all:active', 'model-routing')).toBe('active');
    expect(state('all:active', 'compaction')).toBe('off');
    expect(state('all:active,compaction:active', 'compaction')).toBe('active');
    expect(state('all:active,compaction:shadow', 'compaction')).toBe('shadow');
  });

  it('TS track: a later entry of the same name takes the point back from :off; the last entry wins, as in parseJevEnv', () => {
    const cases = [
      ['model-routing:off,model-routing:shadow', 'shadow'],
      ['model-routing:off,model-routing:active', 'active'],
      ['all:active,model-routing:off,model-routing:active', 'active'],
      ['all:active,model-routing:off,model-routing:shadow', 'shadow'],
      ['model-routing:shadow,model-routing:off', 'off'],
      ['all:active,model-routing:shadow,model-routing:off,model-routing:active', 'active'],
    ];
    for (const [omcJev, want] of cases) {
      expect(pointState('model-routing', parseJevConfig(env(omcJev))), omcJev).toBe(want);
      expect(parseJevEnv('model-routing', env(omcJev)), omcJev).toBe(want);
    }
  });
});

describe('excerpt limit per point', () => {
  it.each([
    [{}, 'model-routing', 12000],
    [{ OMC_JEV_EXCERPT_CHARS: '512' }, 'model-routing', 12000],
    [{ OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '12000' }, 'model-routing', 12000],
    [{ OMC_JEV_EXCERPT_CHARS: '512', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '12000' }, 'model-routing', 12000],
    [{ OMC_JEV_EXCERPT_CHARS_DELEGATION: '300' }, 'model-routing', 12000],
    [{ OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '1e3' }, 'model-routing', 12000],
    [{ OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '0' }, 'model-routing', 12000],
    [{ OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: ' 80 ' }, 'model-routing', 12000],
    [{ OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '80' }, 'model-routing', 80],
    [{}, 'delegation', 200],
    [{ OMC_JEV_EXCERPT_CHARS: '512' }, 'delegation', 512],
    [{ OMC_JEV_EXCERPT_CHARS_DELEGATION: '300' }, 'delegation', 300],
    [{ OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '80' }, 'delegation', 200],
    [{}, 'session-routing', 200],
    [{ OMC_JEV_EXCERPT_CHARS_SESSION_ROUTING: '300' }, 'session-routing', 300],
  ])('reads %j for point %s as %s characters', (env, point, expected) => {
    expect(resolveExcerptChars(point, env)).toBe(expected);
  });

  it('reads only the point variable in pointExcerptChars', () => {
    expect(pointExcerptChars('model-routing', { OMC_JEV_EXCERPT_CHARS: '512' })).toBeUndefined();
    expect(pointExcerptChars('model-routing', { OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '700' })).toBe(700);
  });
});

describe('parseJevEnv plan mode (OMC_JEV_PLAN_MODE)', () => {
  const active = baseEnv({ OMC_JEV: 'model-routing:active' });

  it('leaves plan mode unchanged when OMC_JEV_PLAN_MODE is unset', () => {
    expect(parseJevEnv('model-routing', active, 'plan')).toBe('active');
    expect(parseJevEnv('model-routing', baseEnv(), 'plan')).toBe('shadow');
  });

  it('shadow: active and shadow points run in shadow, unlisted points stay off', () => {
    expect(parseJevEnv('model-routing', { ...active, OMC_JEV_PLAN_MODE: 'shadow' }, 'plan')).toBe('shadow');
    expect(parseJevEnv('model-routing', baseEnv({ OMC_JEV_PLAN_MODE: 'shadow' }), 'plan')).toBe('shadow');
    expect(parseJevEnv('delegation', { ...active, OMC_JEV_PLAN_MODE: 'shadow' }, 'plan')).toBe('off');
  });

  it('off: every point is off in plan mode', () => {
    expect(parseJevEnv('model-routing', { ...active, OMC_JEV_PLAN_MODE: 'off' }, 'plan')).toBe('off');
    expect(parseJevEnv('model-routing', baseEnv({ OMC_JEV: 'all', OMC_JEV_PLAN_MODE: 'off' }), 'plan')).toBe('off');
  });

  it.each([undefined, 'default', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'])(
    'does not apply outside plan mode (%s)',
    (permissionMode) => {
      expect(parseJevEnv('model-routing', { ...active, OMC_JEV_PLAN_MODE: 'off' }, permissionMode)).toBe('active');
    },
  );

  it.each(['active', 'bogus', ''])('ignores an unrecognized value (%j)', (value) => {
    expect(parseJevEnv('model-routing', { ...active, OMC_JEV_PLAN_MODE: value }, 'plan')).toBe('active');
  });
});

describe('OMC_JEV_PROFILE: the script channel and the TS channel agree on every point', () => {
  // Every registered point: a point a later change adds joins the matrix without an edit here.
  const POINTS = JEV_POINT_NAMES;
  const ALL_SHADOW = ['model-routing', 'content-rule-judge'];
  const PROFILES = [undefined, '', 'all-shadow', 'minimal', 'off'];
  const OMC_JEV_VALUES = [
    undefined, '', 'off', 'all', 'all:active', 'all:off', 'model-routing:active', 'delegation:off', 'delegation:active',
    'compaction:active', 'all:active,compaction:active', 'session-routing:shadow', 'all:active,delegation:off', 'all:off,session-routing:active', 'model-routing:shadow,all:active',
  ];

  /** One environment: the key and the log directory are set; the profile and OMC_JEV only when given. Quiet, so the unknown-profile line stays out of the output. */
  const profileEnv = (profile, omcJev) => ({
    TYPESAFE_API_KEY: 'test-key',
    OMC_JEV_LOG_DIR: tmp,
    OMC_JEV_QUIET: '1',
    ...(profile === undefined ? {} : { OMC_JEV_PROFILE: profile }),
    ...(omcJev === undefined ? {} : { OMC_JEV: omcJev }),
  });

  it.each(PROFILES.flatMap((profile) => OMC_JEV_VALUES.map((omcJev) => [profile, omcJev])))(
    'profile %j with OMC_JEV %j: the same state for every point on both channels',
    (profile, omcJev) => {
      const env = profileEnv(profile, omcJev);
      const config = parseJevConfig(env);
      for (const point of POINTS) {
        expect(parseJevEnv(point, env), point).toBe(pointState(point, config));
      }
    },
  );

  it('each profile opts in exactly its points, in shadow, on the script channel', () => {
    const statesOf = (profile) => Object.fromEntries(POINTS.map((point) => [point, parseJevEnv(point, profileEnv(profile, undefined))]));
    expect(statesOf('all-shadow')).toEqual(Object.fromEntries(POINTS.map((point) => [point, ALL_SHADOW.includes(point) ? 'shadow' : 'off'])));
    expect(statesOf('minimal')).toEqual(Object.fromEntries(POINTS.map((point) => [point, 'off'])));
  });

  it('no profile alone gives active, named-only or retired points any state but off', () => {
    expect(POINTS.map((point) => parseJevEnv(point, profileEnv('all-shadow', undefined)))).not.toContain('active');
    for (const point of ['compaction', 'delegation', 'session-routing', 'intent']) {
      expect(parseJevEnv(point, profileEnv('all-shadow', undefined)), point).toBe('off');
    }
  });

  it('OMC_JEV=off and a missing key turn a profile off', () => {
    expect(POINTS.map((point) => parseJevEnv(point, profileEnv('all-shadow', 'off')))).toEqual(POINTS.map(() => 'off'));
    expect(POINTS.map((point) => parseJevEnv(point, { ...profileEnv('all-shadow', undefined), TYPESAFE_API_KEY: undefined }))).toEqual(POINTS.map(() => 'off'));
  });

  it('a literal loopback endpoint needs no key: the profile opts its points in, in shadow, on the script channel', () => {
    const loopbackEnv = (profile, omcJev) => ({ ...profileEnv(profile, omcJev), TYPESAFE_API_KEY: undefined, OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone' });
    expect(POINTS.map((point) => parseJevEnv(point, loopbackEnv('all-shadow', undefined)))).toEqual(POINTS.map((point) => (ALL_SHADOW.includes(point) ? 'shadow' : 'off')));
    expect(POINTS.map((point) => parseJevEnv(point, loopbackEnv('all-shadow', 'off')))).toEqual(POINTS.map(() => 'off'));
  });

  it.each(PROFILES.flatMap((profile) => [undefined, 'all:active', 'off', 'delegation:off'].map((omcJev) => [profile, omcJev])))(
    'a literal loopback endpoint with no key: profile %j with OMC_JEV %j gives the same state for every point on both channels',
    (profile, omcJev) => {
      const env = { ...profileEnv(profile, omcJev), TYPESAFE_API_KEY: undefined, OMC_JEV_ENDPOINT: 'http://127.0.0.1:9/v1/systemone' };
      const config = parseJevConfig(env);
      for (const point of POINTS) {
        expect(parseJevEnv(point, env), point).toBe(pointState(point, config));
      }
    },
  );

  it('an unknown profile changes nothing: the same states as with the variable unset', () => {
    expect(POINTS.map((point) => parseJevEnv(point, profileEnv('minimal', 'all:active')))).toEqual(POINTS.map((point) => parseJevEnv(point, profileEnv(undefined, 'all:active'))));
    expect(POINTS.map((point) => parseJevEnv(point, profileEnv('minimal', undefined)))).toEqual(POINTS.map(() => 'off'));
  });

  // Prints the state of the three registered points: the profile is read on the first of them.
  const UNKNOWN_PROFILE_CODE = `import(${JSON.stringify(pathToFileURL(SCRIPT).href)}).then((m) => {\n` +
    "  for (const point of ['model-routing', 'delegation', 'session-routing']) console.log(m.parseJevEnv(point, process.env));\n" +
    '});';

  it('reports an unknown profile once per process, and not under OMC_JEV_QUIET=1', () => {
    const run = (quiet) => spawnSync(NODE, ['-e', UNKNOWN_PROFILE_CODE], {
      env: { ...process.env, TYPESAFE_API_KEY: 'test-key', OMC_JEV: '', OMC_JEV_PROFILE: 'minimal', OMC_JEV_QUIET: quiet },
      encoding: 'utf8',
    });
    const loud = run('');
    expect(loud.stdout.trim().split('\n')).toEqual(['off', 'off', 'off']);
    expect(loud.stderr.split('\n').filter((line) => line.includes('OMC_JEV_PROFILE'))).toHaveLength(1);
    expect(run('1').stderr).not.toContain('OMC_JEV_PROFILE');
  });

  it.each([
    ['equal to the key', 'test-key'],
    ['holding the key', 'minimal-test-key'],
  ])('prints no part of the value on stderr when the profile is %s', (_case, profile) => {
    const run = spawnSync(NODE, ['-e', UNKNOWN_PROFILE_CODE], {
      env: { ...process.env, TYPESAFE_API_KEY: 'test-key', OMC_JEV: '', OMC_JEV_PROFILE: profile, OMC_JEV_QUIET: '' },
      encoding: 'utf8',
    });
    expect(run.stderr.split('\n').filter((line) => line.includes('OMC_JEV_PROFILE'))).toEqual(['[jev] OMC_JEV_PROFILE is not a known profile (all-shadow): ignored']);
    expect(run.stdout + run.stderr).not.toContain('test-key');
  });
});

describe('wire shape parity with the TS client (#4091)', () => {
  it('serializes score criteria to the ordered list the API requires', () => {
    const wire = serializeQuestions({
      staleness: { type: 'score', criteria: { fresh: 'Fresh', aging: 'Aging', stale: 'Stale' } },
    });
    expect(wire.staleness.criteria).toEqual(['Fresh', 'Aging', 'Stale']);
  });

  it('keeps question names from data as plain keys: __proto__, constructor, toString and hasOwnProperty are entries of their own', () => {
    const questions = JSON.parse('{"__proto__":{"type":"score","criteria":{"low":"Low","high":"High"}},"constructor":{"type":"noul","criteria":{"true":"yes"}},"toString":{"type":"noul","criteria":{"true":"on"}},"hasOwnProperty":{"type":"noul","criteria":{"false":"off"}}}');
    const wire = serializeQuestions(questions);
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) expect(Object.hasOwn(wire, name), name).toBe(true);
    expect(wire['__proto__'].criteria).toEqual(['Low', 'High']);
    expect(wire.constructor.criteria).toEqual({ true: 'yes' });
    expect(wire.toString.criteria).toEqual({ true: 'on' });
    expect(wire.hasOwnProperty.criteria).toEqual({ false: 'off' });
    expect(Object.keys(JSON.parse(JSON.stringify(wire))).sort()).toEqual(['__proto__', 'constructor', 'hasOwnProperty', 'toString'].sort());
    expect(Object.prototype).not.toHaveProperty('type');
  });

  it('bounds state keys from data without dropping them: __proto__ stays an own key of the output', () => {
    const state = JSON.parse('{"__proto__":{"text":"abcdef"},"constructor":"ghijkl","toString":["mnopqr"],"hasOwnProperty":"stuvwx"}');
    const bounded = boundExcerpts(state, 3);
    expect(Object.keys(JSON.parse(JSON.stringify(bounded))).sort()).toEqual(['__proto__', 'constructor', 'hasOwnProperty', 'toString']);
    expect(bounded['__proto__'].text).toBe('abc');
    expect(bounded.constructor).toBe('ghi');
    expect(bounded.toString).toEqual(['mno']);
    expect(bounded.hasOwnProperty).toBe('stu');
    expect(Object.prototype).not.toHaveProperty('text');
  });

  it('leaves choice and noul criteria as the named map', () => {
    const wire = serializeQuestions({
      done: { type: 'noul', criteria: { true: 'yes', false: 'no' } },
    });
    expect(wire.done.criteria).toEqual({ true: 'yes', false: 'no' });
  });

  it('sends the serialized questions on the wire', async () => {
    let body;
    const fetchFn = async (_url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ answers: { staleness: { type: 'score', score: 2 } } }) };
    };
    await resolveRequest(
      { point: 'model-routing', state: { p: 'x' }, questions: { staleness: { type: 'score', criteria: { fresh: 'Fresh', stale: 'Stale' } } }, heuristic: 1 },
      baseEnv({ OMC_JEV: 'model-routing' }),
      fetchFn,
    );
    expect(body.questions.staleness.criteria).toEqual(['Fresh', 'Stale']);
  });
});

describe('readRequestFile', () => {
  it('reads the request and deletes the file so tool input never lingers', () => {
    // Create temp dir with omc-jev- prefix to match the pattern readRequestFile checks for deletion
    const jevTmpDir = mkdtempSync(join(tmpdir(), 'omc-jev-'));
    onExit(() => rmSync(jevTmpDir, { recursive: true, force: true }));
    const path = join(jevTmpDir, 'request.json');
    writeFileSync(path, JSON.stringify({ point: 'model-routing', heuristic: true }), 'utf8');
    expect(readRequestFile(path)).toEqual({ point: 'model-routing', heuristic: true });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(jevTmpDir)).toBe(false);
  });
});

describe('validateJevResponse', () => {
  it('accepts a valid answers object and rejects invalid shapes', () => {
    validateJevResponse({ answers: { a: { type: 'choice', choice: 'x' } } });
    expect(() => validateJevResponse(null)).toThrow();
    expect(() => validateJevResponse({ answers: {} })).toThrow();
    expect(() => validateJevResponse({ answers: { a: {} } })).toThrow();
  });
});

describe('resolveRequest', () => {
  it('off: zero fetch, no log', async () => {
    let fetched = false;
    const fetchFn = async () => { fetched = true; };
    // delegation is named-only: the model-routing entry of baseEnv does not switch it on
    const dir = mkdtempSync(join(tmpdir(), 'jev-resolve-off-'));
    onExit(() => rmSync(dir, { recursive: true, force: true }));
    const result = await resolveRequest({ point: 'delegation', state: {}, questions: QUESTIONS }, baseEnv({ OMC_JEV_LOG_DIR: dir }), fetchFn);
    expect(result.mode).toBe('off');
    expect(fetched).toBe(false);
    expect(existsSync(join(dir, 'shadow.jsonl'))).toBe(false);
  });

  it('state mask failure: one stderr line that names no part of the state; none under OMC_JEV_QUIET=1', async () => {
    // The same state the secret-path case above omits: the mask fails and the line says so without the state.
    const state = { task: 'Do not touch the .env handling.' };
    const noFetch = async () => { throw new Error('no request expected'); };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await resolveRequest({ point: 'model-routing', state, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv({ OMC_JEV: 'model-routing:active' }), noFetch);
      expect(result.mode).toBe('degraded');
      const lines = spy.mock.calls.map((call) => call.join(' ')).filter((line) => line.startsWith('[jev] model-routing'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('state not sent: secret path');
      expect(lines[0]).not.toContain('Do not touch');
      spy.mockClear();
      await resolveRequest({ point: 'model-routing', state, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_QUIET: '1' }), noFetch);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('retry_s of a 429 with an HTTP-date Retry-After is the time up to that date', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jev-resolve-retry-'));
    const breakerDir = mkdtempSync(join(tmpdir(), 'jev-resolve-breaker-'));
    onExit(() => rmSync(dir, { recursive: true, force: true }));
    onExit(() => rmSync(breakerDir, { recursive: true, force: true }));
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-22T10:00:00.000Z'));
      const fetchFn = async () => ({ ok: false, status: 429, headers: new Headers({ 'retry-after': 'Tue, 22 Dec 2026 10:03:00 GMT' }), text: async () => '' });
      const result = await resolveRequest({ point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv({ OMC_JEV_LOG_DIR: dir, OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: breakerDir }), fetchFn);
      expect(result.mode).toBe('degraded');
      const line = JSON.parse(readFileSync(join(dir, 'shadow.jsonl'), 'utf8').trim().split('\n').pop());
      expect(line.error).toEqual({ status: 429, kind: 'http-429', retry_s: 180 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shadow: one fetch, one log line, heuristic preserved', async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) });
    const result = await resolveRequest({ point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv(), fetchFn);
    expect(result.mode).toBe('shadow');
    expect(result.answer).toEqual({ type: 'choice', choice: 'opus' });
    const line = JSON.parse(readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop());
    expect(line).toMatchObject({ point: 'model-routing', mode: 'shadow', heuristic: 'sonnet', jev: { choice: 'opus' } });
  });

  it('a served model that holds part of the key is withheld in the result and in the log line, where the 100-character cut would split the key run', async () => {
    const key = 'tsk-test-SECRET-KEY-8f3a2c91';
    // 95 characters that hold no part of the key, then 12 of it: the cut would keep 5 of them.
    const model = 'm'.repeat(95) + key.slice(0, 12);
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } }, model }) });
    const result = await resolveRequest({ point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv({ TYPESAFE_API_KEY: key }), fetchFn);
    expect(result.jevModel).toBe('[withheld]');
    const line = JSON.parse(readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop());
    expect(line.model).toBe('[withheld]');
    expect(JSON.stringify(line)).not.toContain(key.slice(0, 5));
  });

  it('active-by-env: Jev decides (mode active, answer returned)', async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) });
    const result = await resolveRequest({ point: 'model-routing', state: {}, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active' }), fetchFn);
    expect(result.mode).toBe('active');
    expect(result.answer).toEqual({ type: 'choice', choice: 'opus' });
  });

  it('plan mode with OMC_JEV_PLAN_MODE=shadow: the request permission mode makes an active point resolve and log as shadow', async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) });
    const result = await resolveRequest(
      { point: 'model-routing', state: {}, questions: QUESTIONS, heuristic: 'haiku', permissionMode: 'plan' },
      baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_PLAN_MODE: 'shadow' }),
      fetchFn,
    );
    expect(result.mode).toBe('shadow');
    const line = JSON.parse(readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop());
    expect(line).toMatchObject({ point: 'model-routing', mode: 'shadow', heuristic: 'haiku', jev: { choice: 'opus' } });
  });

  it('plan mode with OMC_JEV_PLAN_MODE=off: zero fetch', async () => {
    let fetched = false;
    const fetchFn = async () => { fetched = true; };
    const result = await resolveRequest(
      { point: 'model-routing', state: {}, questions: QUESTIONS, permissionMode: 'plan' },
      baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_PLAN_MODE: 'off' }),
      fetchFn,
    );
    expect(result.mode).toBe('off');
    expect(fetched).toBe(false);
  });

  it('degrades on HTTP error and logs jev:null', async () => {
    const fetchFn = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const result = await resolveRequest({ point: 'model-routing', state: {}, questions: QUESTIONS }, baseEnv(), fetchFn);
    expect(result.mode).toBe('degraded');
    expect(result.answer).toBeNull();
    const line = JSON.parse(readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop());
    expect(line.mode).toBe('degraded');
    expect(line.jev).toBeNull();
    expect(result.answers).toBeNull();
    expect(line.answers).toBeNull();
  });

  it('returns and logs every answer by question name, whatever their order', async () => {
    const answers = {
      effort: { type: 'score', score: 1.2, confidence: 0.7, legend: { 0: 'low', 1: 'medium', 2: 'high', 3: 'xhigh', 4: 'max' }, probabilities: { 0: 0.1, 1: 0.5, 2: 0.3, 3: 0.05, 4: 0.05 } },
      'model-tier': { type: 'choice', choice: 'sonnet', confidence: 0.9, probabilities: { haiku: 0.05, sonnet: 0.9, opus: 0.05 } },
    };
    const questions = {
      'model-tier': QUESTIONS.route,
      effort: { type: 'score', criteria: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
    };
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ answers }) });
    const result = await resolveRequest({ point: 'model-routing', state: {}, questions }, baseEnv({ OMC_JEV: 'model-routing:active' }), fetchFn);
    expect(result.mode).toBe('active');
    // `answer` is the answer to the first question asked, not the first one the server sent.
    expect(result.answer).toEqual(answers['model-tier']);
    expect(result.answers).toEqual(answers);
    const line = JSON.parse(readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop());
    expect(line.jev).toEqual(answers['model-tier']);
    expect(line.confidence).toBe(0.9);
    expect(line.answers).toEqual(answers);
  });

  it('falls back to the first answer in server order when the first question has no answer', async () => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ answers: { other: { type: 'choice', choice: 'opus' } } }) });
    const result = await resolveRequest({ point: 'model-routing', state: {}, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active' }), fetchFn);
    expect(result.answer).toEqual({ type: 'choice', choice: 'opus' });
  });

  it('bounds excerpts before send and log', async () => {
    let body;
    const fetchFn = async (_url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'x' } } }) }; };
    await resolveRequest({ point: 'delegation', state: { prompt: 'a'.repeat(500) }, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'delegation', OMC_JEV_EXCERPT_CHARS: '50' }), fetchFn);
    expect(body.state.prompt).toHaveLength(50);
  });

  it('sends question definitions whole, whatever OMC_JEV_EXCERPT_CHARS is', async () => {
    let body;
    const fetchFn = async (_url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'x' } } }) }; };
    const questions = { route: { type: 'choice', instructions: 'i'.repeat(300), criteria: { haiku: 'h'.repeat(300), opus: 'o'.repeat(300) } } };
    await resolveRequest({ point: 'delegation', state: { prompt: 'a'.repeat(500) }, questions }, baseEnv({ OMC_JEV: 'delegation', OMC_JEV_EXCERPT_CHARS: '50' }), fetchFn);
    expect(body.state.prompt).toHaveLength(50);
    expect(body.questions.route.instructions).toHaveLength(300);
    expect(body.questions.route.criteria.opus).toHaveLength(300);
  });

  it('model-routing sends up to 12000 characters of state by default and ignores OMC_JEV_EXCERPT_CHARS', async () => {
    let body;
    const fetchFn = async (_url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'x' } } }) }; };
    await resolveRequest({ point: 'model-routing', state: { prompt: 'a'.repeat(12500) }, questions: QUESTIONS }, baseEnv({ OMC_JEV_EXCERPT_CHARS: '50' }), fetchFn);
    expect(body.state.prompt).toHaveLength(12000);
  });

  it('bounds the state of one point with its own OMC_JEV_EXCERPT_CHARS_<POINT> variable', async () => {
    const bodies = [];
    const fetchFn = async (_url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'x' } } }) }; };
    const env = baseEnv({ OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '300' });
    await resolveRequest({ point: 'model-routing', state: { prompt: 'a'.repeat(500) }, questions: QUESTIONS }, env, fetchFn);
    // The global variable does not reach a point with its own default: model-routing keeps 12000.
    await resolveRequest({ point: 'model-routing', state: { prompt: 'a'.repeat(500) }, questions: QUESTIONS }, baseEnv({ OMC_JEV_EXCERPT_CHARS: '50' }), fetchFn);
    expect(bodies[0].state.prompt).toHaveLength(300);
    expect(bodies[1].state.prompt).toHaveLength(500);
  });

  it('falls back to the safe excerpt default for a truncated numeric override', async () => {
    let body;
    const fetchFn = async (_url, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'x' } } }) }; };
    await resolveRequest({ point: 'delegation', state: { prompt: 'a'.repeat(500) }, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'delegation', OMC_JEV_EXCERPT_CHARS: '1e3' }), fetchFn);
    expect(body.state.prompt).toHaveLength(200);
  });

  it('delegation sends 200 characters of state by default, obeys OMC_JEV_EXCERPT_CHARS, then its own variable', async () => {
    const bodies = [];
    const fetchFn = async (_url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'x' } } }) }; };
    const state = { prompt: 'a'.repeat(500) };
    await resolveRequest({ point: 'delegation', state, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'delegation' }), fetchFn);
    await resolveRequest({ point: 'delegation', state, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'delegation', OMC_JEV_EXCERPT_CHARS: '50' }), fetchFn);
    await resolveRequest({ point: 'delegation', state, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'delegation', OMC_JEV_EXCERPT_CHARS: '50', OMC_JEV_EXCERPT_CHARS_DELEGATION: '300' }), fetchFn);
    expect(bodies.map((body) => body.state.prompt.length)).toEqual([200, 50, 300]);
  });

  it.each(['1e3', '2147483648'])(
    'does not turn an invalid timeout into a 1ms deadline (%s)',
    async timeout => {
      const fetchFn = async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
      };
      const result = await resolveRequest(
        { point: 'model-routing', state: {}, questions: QUESTIONS },
        baseEnv({ OMC_JEV_TIMEOUT_MS: timeout }),
        fetchFn,
      );
      expect(result.mode).toBe('shadow');
      expect(result.answer).toEqual({ type: 'choice', choice: 'opus' });
    },
  );

  it.each([
    ['a choice outside the declared criteria', QUESTIONS, 'us.anthropic.claude-sonnet-4-6-v1:0'],
    ['a non-primitive choice', QUESTIONS, ['sonnet']],
    ['a non-boolean noul answer', { done: { type: 'noul', criteria: { yes: 'done', no: 'not done' } } }, 'true'],
    ['a non-numeric score', { size: { type: 'score', criteria: { low: 'l', high: 'h' } } }, '2'],
  ])('logs %s as a non-comparable null heuristic', async (_label, questions, heuristic) => {
    const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) });
    await resolveRequest({ point: 'model-routing', state: {}, questions, heuristic }, baseEnv(), fetchFn);
    const line = JSON.parse(readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop());
    expect(line.heuristic).toBeNull();
  });
});

describe('literal loopback endpoint: the key rule (no key needed, none sent)', () => {
  const LOOPBACK = 'http://127.0.0.1:9/v1/systemone';
  const answered = () => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) });

  it('parseJevEnv: a loopback endpoint enables a point without a key; localhost and the default endpoint do not', () => {
    const noKey = { OMC_JEV: 'model-routing', OMC_JEV_LOG_DIR: tmp };
    expect(parseJevEnv('model-routing', { ...noKey, OMC_JEV_ENDPOINT: LOOPBACK })).toBe('shadow');
    expect(parseJevEnv('model-routing', { ...noKey, OMC_JEV_ENDPOINT: 'http://[::1]:9/v1' })).toBe('shadow');
    expect(parseJevEnv('model-routing', { ...noKey, OMC_JEV_ENDPOINT: 'http://localhost:9/v1' })).toBe('off');
    expect(parseJevEnv('model-routing', noKey)).toBe('off');
    expect(parseJevEnv('model-routing', { ...noKey, OMC_JEV_ENDPOINT: LOOPBACK, OMC_JEV: 'off' })).toBe('off');
  });

  it('jevModeFor and isJevShadowOptedIn, the entry points of the hooks, follow the same rule without a key', () => {
    const noKey = { OMC_JEV: 'model-routing', OMC_JEV_LOG_DIR: tmp };
    expect(jevModeFor('model-routing', { ...noKey, OMC_JEV_ENDPOINT: LOOPBACK })).toBe('shadow');
    expect(isJevShadowOptedIn('model-routing', { ...noKey, OMC_JEV_ENDPOINT: LOOPBACK })).toBe(true);
    expect(jevModeFor('model-routing', { ...noKey, OMC_JEV_ENDPOINT: 'http://[::1]:9/v1' })).toBe('shadow');
    expect(jevModeFor('model-routing', { ...noKey, OMC_JEV_ENDPOINT: 'http://localhost:9/v1' })).toBe('off');
    expect(isJevShadowOptedIn('model-routing', { ...noKey, OMC_JEV_ENDPOINT: 'http://localhost:9/v1' })).toBe(false);
    expect(jevModeFor('model-routing', noKey)).toBe('off');
    expect(isJevShadowOptedIn('model-routing', noKey)).toBe(false);
  });

  it('parseJevEnv agrees with pointState for every combination of key and endpoint', () => {
    for (const endpoint of [LOOPBACK, 'http://[::1]:9/v1', 'http://localhost:9/v1', undefined]) {
      for (const key of [undefined, 'test-key']) {
        const env = { OMC_JEV: 'model-routing:active', OMC_JEV_LOG_DIR: tmp, TYPESAFE_API_KEY: key, OMC_JEV_ENDPOINT: endpoint };
        expect(parseJevEnv('model-routing', env), `${endpoint} / ${key}`).toBe(pointState('model-routing', parseJevConfig(env)));
      }
    }
  });

  it('resolveRequest: a loopback endpoint gets no Authorization header, with or without a key', async () => {
    for (const key of [undefined, 'test-key']) {
      const seen = [];
      const fetchFn = async (url, init) => { seen.push({ url, headers: init.headers }); return answered(); };
      const result = await resolveRequest({ point: 'model-routing', state: {}, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv({ TYPESAFE_API_KEY: key, OMC_JEV_ENDPOINT: LOOPBACK }), fetchFn);
      expect(result.mode).toBe('shadow');
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe(LOOPBACK);
      expect(seen[0].headers).not.toHaveProperty('Authorization');
    }
  });

  it('resolveRequest: localhost sends the key with a key and nothing without one', async () => {
    const seen = [];
    const fetchFn = async (url, init) => { seen.push({ url, headers: init.headers }); return answered(); };
    await resolveRequest({ point: 'model-routing', state: {}, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv({ OMC_JEV_ENDPOINT: 'http://localhost:9/v1' }), fetchFn);
    expect(seen[0].headers.Authorization).toBe('Bearer test-key');
    let fetched = false;
    const result = await resolveRequest({ point: 'model-routing', state: {}, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv({ TYPESAFE_API_KEY: undefined, OMC_JEV_ENDPOINT: 'http://localhost:9/v1' }), async () => { fetched = true; return answered(); });
    expect(result.mode).toBe('off');
    expect(fetched).toBe(false);
  });
});

describe('state mask', () => {
  const okFetch = (bodies) => async (_url, init) => {
    bodies.push(String(init.body));
    return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
  };

  it('sends and logs a state without secrets', async () => {
    const ghp = 'ghp_' + 'A'.repeat(36);
    const state = { prompt: `use ${ghp}\ncat /home/u/.ssh/id_ed25519`, config: { password: 'hunter2zzQ', totalTokens: 1234 } };
    const bodies = [];
    const result = await resolveRequest({ point: 'model-routing', state, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active' }), okFetch(bodies));
    expect(result.mode).toBe('active');
    expect(bodies).toHaveLength(1);
    const line = readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop();
    for (const text of [bodies[0], line]) {
      expect(text).not.toContain(ghp);
      expect(text).not.toContain('hunter2zzQ');
      expect(text).not.toContain('id_ed25519');
      expect(text).toContain('1234');
    }
  });

  it('masks a token under a cwd key at any place of the state, and keeps a UUID under session_id at the top only', async () => {
    const ghp = 'ghp_' + 'A'.repeat(36);
    const uuid = '8f14e45f-ceea-4672-8a3e-5e1b6f3d2a10';
    const state = { session_id: uuid, cwd: '/tmp/' + ghp, toolName: 'Edit', toolInput: { cwd: '/tmp/' + ghp, session_id: uuid, nested: [{ cwd: '/tmp/' + ghp }] } };
    const expected = { session_id: uuid, cwd: '/tmp/ghp_***', toolName: 'Edit', toolInput: { cwd: '/tmp/ghp_***', session_id: '***', nested: [{ cwd: '/tmp/ghp_***' }] } };
    const bodies = [];
    const result = await resolveRequest({ point: 'model-routing', state, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active' }), okFetch(bodies));
    expect(result.mode).toBe('active');
    expect(bodies).toHaveLength(1);
    const line = readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop();
    expect(JSON.parse(bodies[0]).state).toEqual(expected);
    expect(JSON.parse(line).state).toEqual(expected);
    for (const text of [bodies[0], line]) expect(text).not.toContain(ghp);
  });

  // The state of a request is JSON (stdin or the request file), so a cycle cannot reach the script: depth can.
  const nested = (levels) => JSON.parse('{"a":'.repeat(levels) + '"leaf"' + '}'.repeat(levels));
  const lastLine = () => JSON.parse(readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop());

  it('sends nothing and degrades when the state cannot be masked, logging a marker instead of the state', async () => {
    const state = nested(65);
    const bodies = [];
    const result = await resolveRequest({ point: 'model-routing', state, questions: QUESTIONS, heuristic: 'sonnet', tool_use_id: 'toolu_1' }, baseEnv({ OMC_JEV: 'model-routing:active' }), okFetch(bodies));
    expect(result).toMatchObject({ mode: 'degraded', answer: null, answers: null });
    expect(bodies).toHaveLength(0);
    expect(lastLine()).toMatchObject({ mode: 'degraded', state: '[state not sent: mask failed]', jev: null, heuristic: 'sonnet', tool_use_id: 'toolu_1' });
  });

  it('sends a state of 64 levels', async () => {
    const bodies = [];
    const result = await resolveRequest({ point: 'model-routing', state: nested(63), questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active' }), okFetch(bodies));
    expect(result.mode).toBe('active');
    expect(bodies).toHaveLength(1);
  });

  it('sends nothing when a string of the state is a secret path whole, and logs its own marker', async () => {
    const bodies = [];
    const result = await resolveRequest({ point: 'model-routing', state: { task: 'Do not touch the .env handling.' }, questions: QUESTIONS, heuristic: 'sonnet' }, baseEnv({ OMC_JEV: 'model-routing:active' }), okFetch(bodies));
    expect(result).toMatchObject({ mode: 'degraded', answer: null });
    expect(bodies).toHaveLength(0);
    expect(lastLine()).toMatchObject({ mode: 'degraded', state: '[state not sent: secret path]', jev: null });
  });

  it('sends a string that is only partly omitted', async () => {
    const bodies = [];
    await resolveRequest({ point: 'model-routing', state: { task: 'fix the build\ncat /srv/app/.env' }, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active' }), okFetch(bodies));
    expect(JSON.parse(bodies[0]).state.task).toBe('fix the build\n[line omitted: secret path]');
  });

  it('masks a secret that starts just before the edge of the window whole, in the body and in the log', async () => {
    const ghp = 'ghp_' + 'A'.repeat(36);
    const bodies = [];
    const env = baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '100' });
    await resolveRequest({ point: 'model-routing', state: { task: ' '.repeat(95) + ghp + ' tail' }, questions: QUESTIONS }, env, okFetch(bodies));
    for (const text of [bodies[0], readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop()]) {
      expect(text).not.toMatch(/ghp_[A-Za-z0-9]/);
    }
  });

  it('masks a private key block of RSA 4096 size that starts 100 characters before the edge of the window', async () => {
    const body = ('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC' + 'x'.repeat(14)).repeat(40);
    const text = 'a'.repeat(100) + '\n-----BEGIN RSA PRIVATE KEY-----\n' + body + '\n-----END RSA PRIVATE KEY-----\nafter';
    const bodies = [];
    const env = baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '200' });
    await resolveRequest({ point: 'model-routing', state: { task: text }, questions: QUESTIONS }, env, okFetch(bodies));
    for (const sent of [bodies[0], readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop()]) {
      expect(sent).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj');
    }
  });
});

describe('state mask: what the cut removes', () => {
  const okFetch = (bodies) => async (_url, init) => {
    bodies.push(String(init.body));
    return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
  };
  const lastLine = () => readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop();

  it('masks URL credentials whose "@" is beyond the margin, in the body and in the log', async () => {
    const task = 'deploy to https://user:' + 'abcdefghij'.repeat(30) + 'z'.repeat(400) + '@host/x';
    const bodies = [];
    const env = baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '100' });
    await resolveRequest({ point: 'model-routing', state: { task }, questions: QUESTIONS }, env, okFetch(bodies));
    expect(bodies).toHaveLength(1);
    for (const text of [bodies[0], lastLine()]) {
      expect(text).not.toContain('abcdefghij');
      expect(text).toContain('https://user:***');
    }
  });

  it('sends nothing when the sent part of a string is a secret path whole and plain text follows in the margin', async () => {
    const task = '/home/u/.ssh/id_ed25519\n' + ' \n'.repeat(100) + 'plain text that nobody sends';
    const bodies = [];
    const env = baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '100' });
    const result = await resolveRequest({ point: 'model-routing', state: { task }, questions: QUESTIONS, heuristic: 'sonnet' }, env, okFetch(bodies));
    expect(result).toMatchObject({ mode: 'degraded', answer: null });
    expect(bodies).toHaveLength(0);
    expect(JSON.parse(lastLine())).toMatchObject({ mode: 'degraded', state: '[state not sent: secret path]' });
  });
});

describe('state mask: the tail of the cut and the keys', () => {
  const okFetch = (bodies) => async (_url, init) => {
    bodies.push(String(init.body));
    return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
  };
  const lastLine = () => readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop();
  const env = () => baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '200' });

  it('masks a token that the cut crosses whose digit comes after the cut, in the body and in the log', async () => {
    const task = ' '.repeat(190) + 'A'.repeat(600) + '1' + 'B'.repeat(100) + ' end';
    const bodies = [];
    await resolveRequest({ point: 'model-routing', state: { task }, questions: QUESTIONS }, env(), okFetch(bodies));
    expect(bodies).toHaveLength(1);
    for (const text of [bodies[0], lastLine()]) expect(text).not.toMatch(/AAA/);
  });

  it('omits the last line when its secret path is beyond the cut, also after a shortened token', async () => {
    const task = 'Q9'.repeat(300) + '\necho hunter2 > ' + 'x '.repeat(400) + '~/.ssh/id_ed25519';
    const bodies = [];
    await resolveRequest({ point: 'model-routing', state: { task }, questions: QUESTIONS }, env(), okFetch(bodies));
    expect(bodies).toHaveLength(1);
    for (const text of [bodies[0], lastLine()]) expect(text).not.toContain('hunter2');
  });

  it('masks the value under a key with an acronym or a glued prefix', async () => {
    const bodies = [];
    await resolveRequest({ point: 'model-routing', state: { DBPassword: 'hunter2zzQ', APIToken: 'plain-token-value', userpassword: 'second-secret', ok: 'fine' }, questions: QUESTIONS }, env(), okFetch(bodies));
    for (const text of [bodies[0], lastLine()]) {
      for (const secret of ['hunter2zzQ', 'plain-token-value', 'second-secret']) expect(text).not.toContain(secret);
      expect(text).toContain('fine');
    }
  });
});

describe('state mask: plural keys, bearer with ~, arguments and pairs', () => {
  const okFetch = (bodies) => async (_url, init) => {
    bodies.push(String(init.body));
    return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
  };
  const lastLine = () => readFileSync(join(tmp, 'shadow.jsonl'), 'utf8').trim().split('\n').pop();
  const env = () => baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '200' });
  const send = async (state) => {
    const bodies = [];
    await resolveRequest({ point: 'model-routing', state, questions: QUESTIONS }, env(), okFetch(bodies));
    expect(bodies).toHaveLength(1);
    return [bodies[0], lastLine()];
  };

  it('masks a bearer value with ~ that the cut crosses, after a shortened token', async () => {
    // the value starts 7 characters before the cut, and a bearer value needs 8: the rule can only see it if the run goes on past the ~
    const task = 'Q9'.repeat(300) + ' ' + ' '.repeat(97) + 'Bearer ' + 'abcdef~' + 'ghijk'.repeat(60);
    for (const text of await send({ task })) expect(text).not.toContain('abcdef~');
  });

  it('masks the value under accessTokens and the arguments after a secret flag, and the value of a pair', async () => {
    const state = { accessTokens: ['tok_hunter2zz', 'tok-one-zzQ'], refreshTokens: 'hunter2zz', argv: ['run', '--password', 'arg-secret-zzQ'], env: [{ name: 'DB_PASSWORD', value: 'pair-secret-zzQ' }], ok: 'fine' };
    for (const text of await send(state)) {
      for (const secret of ['tok_hunter2zz', 'hunter2zz', 'tok-one-zzQ', 'arg-secret-zzQ', 'pair-secret-zzQ']) expect(text).not.toContain(secret);
      expect(text).toContain('fine');
    }
  });
});

describe('state mask: the program of a command that has a long path', () => {
  const okFetch = (bodies) => async (_url, init) => {
    bodies.push(String(init.body));
    return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
  };

  it('masks the value of -p after a program whose path is longer than the window, in the body and in the log', async () => {
    // the base name of the path is at its end, 806 characters from the start, beyond the window of 200 + 512
    const argv = ['/' + 'd/'.repeat(400) + 'mysql', '-p', 'hunter2zzQ'];
    const bodies = [];
    await resolveRequest({ point: 'model-routing', state: { argv }, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '200' }), okFetch(bodies));
    expect(bodies).toHaveLength(1);
    const log = readFileSync(join(tmp, 'shadow.jsonl'), 'utf8');
    for (const text of [bodies[0], log]) expect(text).not.toContain('hunter2zzQ');
  });
});

describe('state mask: the options of a command line in every way they are written', () => {
  const okFetch = (bodies) => async (_url, init) => {
    bodies.push(String(init.body));
    return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
  };

  it.each([
    ['a command with the user stuck to -u', { command: 'curl -uuser:hunter2zzQ https://h/' }],
    ['an array with the user stuck to -u', { argv: ['curl', '-uuser:hunter2zzQ', 'https://h/'] }],
    ['a command with -u in a cluster of flags', { command: 'curl -sSu user:hunter2zzQ https://h/' }],
    ['an array with --proxy-user', { argv: ['curl', '--proxy-user', 'user:hunter2zzQ', 'https://h/'] }],
    ['a command with a quoted value', { command: "mysql -p'a hunter2zzQ' db" }],
    ['a command with an escaped quote inside a quoted --user', { command: 'curl --user "name:pre\\"suffix hunter2zzQ"' }],
    ['a command with a separator after an escaped quote before -U', { command: 'curl -H "X-Note: foo\\";bar" -U u:hunter2zzQ https://host' }],
    ['a command with a quoted Cookie value', { command: "curl -H 'Cookie: \"sid=hunter2zzQ\"' https://host" }],
    ['a URL with an empty user name', { command: 'psql postgresql://:hunter2zzQ@db/app' }],
    ['a URL with an @ in the password', { command: 'curl http://u:p@ss:hunter2zzQ@h/x' }],
  ])('masks the credential of %s, in the body and in the log', async (_name, state) => {
    const bodies = [];
    await resolveRequest({ point: 'model-routing', state, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active', OMC_JEV_EXCERPT_CHARS_MODEL_ROUTING: '200' }), okFetch(bodies));
    expect(bodies).toHaveLength(1);
    const log = readFileSync(join(tmp, 'shadow.jsonl'), 'utf8');
    for (const text of [bodies[0], log]) expect(text).not.toContain('hunter2zzQ');
  });
});

describe('state mask: the time before the request', () => {
  // The mask runs before the request timeout is armed, so its cost must not grow with the size of the state: a long prompt
  // or a long name is read up to the window only. Without the bound these took 0.5 to 2.5 s.
  const repeatTo = (unit, n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const SIZE = 32 * 1024 * 1024;
  const states = {
    'a prompt of one line': () => ({ prompt: repeatTo('/srv/app/dir/', SIZE) }),
    'a key': () => ({ [repeatTo('the quick brown fox ', SIZE)]: 'v' }),
    'the name of a pair': () => ({ name: repeatTo('k', SIZE), value: 'v' }),
    'the path of a program': () => ({ argv: [repeatTo('d/', SIZE) + 'mysql', '-p', 'hunter2zzQ', 'db'] }),
    'a cluster of flags': () => ({ command: `-${repeatTo('sS', SIZE)}` }),
    'options and quotes': () => ({ command: repeatTo('-u "', SIZE) }),
    'a program and many commands': () => ({ command: `${repeatTo('mysql ;', SIZE)} -p x` }),
    'headers': () => ({ command: repeatTo('Authorization: "', SIZE) }),
    'escaped quotes': () => ({ command: `curl -u "${repeatTo('\\"', SIZE)}` }),
    'nested substitutions': () => ({ command: `curl ${repeatTo('"$(', SIZE)}` }),
    'cookie quotes': () => ({ command: repeatTo('Cookie: "', SIZE) }),
    'headers and single quotes': () => ({ command: repeatTo("-H 'X-Api-Key: \"", SIZE) }),
    'urls with an empty user': () => ({ command: repeatTo('//:', SIZE) }),
    'a long password and no @': () => ({ command: `//u:${repeatTo('a', SIZE)}` }),
  };

  it.each(Object.keys(states))('sends %s of 32 MiB after milliseconds of masking', async (name) => {
    const state = states[name]();
    // the best of three requests: a pause of the machine in one of them is no cost of the mask
    const times = [];
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      let before = -1;
      const fetchFn = async () => {
        before = performance.now() - started;
        return { ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) };
      };
      const result = await resolveRequest({ point: 'model-routing', state, questions: QUESTIONS }, baseEnv({ OMC_JEV: 'model-routing:active' }), fetchFn);
      expect(result.mode).toBe('active');
      expect(before).toBeGreaterThanOrEqual(0);
      times.push(before);
    }
    expect(Math.min(...times)).toBeLessThan(250);
  });
});

describe('end-to-end child process', () => {
  it('a plain-Node caller feeds stdin JSON to the child and reads the result from stdout', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ answers: { route: { type: 'choice', choice: 'opus', confidence: 0.9 } } }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    onExit(() => new Promise((resolve) => server.close(resolve)));
    const port = server.address().port;

    const result = await new Promise((resolve, reject) => {
      const child = execFile(NODE, [SCRIPT], {
        env: { ...process.env, TYPESAFE_API_KEY: 'test-key', OMC_JEV: 'model-routing:active', OMC_JEV_ENDPOINT: 'http://127.0.0.1:' + port, OMC_JEV_LOG_DIR: tmp },
      }, (error, stdout) => { if (error) reject(error); else resolve(JSON.parse(stdout)); });
      child.stdin.write(JSON.stringify({ point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' }));
      child.stdin.end();
    });

    expect(result).toMatchObject({ mode: 'active', answer: { type: 'choice', choice: 'opus' } });
  });
});
