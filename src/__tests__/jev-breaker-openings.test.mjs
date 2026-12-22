/* global process */
/**
 * Tests for the breaker's quiet short outages and its openings log under
 * OMC_JEV_BREAKER_TIMEOUT_LOW=1 (scripts/lib/jev-breaker.mjs): the notice of
 * no-response outages, the reason an opening keeps when a no-response failure
 * extends it, and the one row per opening that the daily guard counts.
 *
 * .mjs so vitest picks it up without tsc typechecking the untyped scripts.
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { breakerSettings, claimOutageNotice, classifyFailure, openingsDirOf, outageMessage, readBreaker, recordFailure } from '../../scripts/lib/jev-breaker.mjs';

const ENDPOINT = 'http://127.0.0.1:9/v1/systemone';
const MINUTE = 60_000;
const T0 = Date.parse('2026-11-09T12:00:00Z');
const NO_RESPONSE = classifyFailure({ noResponse: true });

const tmp = mkdtempSync(join(tmpdir(), 'jev-breaker-openings-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 }));

let caseCount = 0;

/** Breaker settings in a directory of their own; `flag` sets OMC_JEV_BREAKER_TIMEOUT_LOW=1. */
function settingsWith(flag) {
  caseCount += 1;
  const env = { OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: join(tmp, 'case-' + caseCount) };
  if (flag) env.OMC_JEV_BREAKER_TIMEOUT_LOW = '1';
  return breakerSettings(env, ENDPOINT, 'test-key');
}

/** Three failures without a response, a second apart from `at`: the third opens the breaker for a minute. */
function noResponseBurst(settings, at) {
  let opened;
  for (const offset of [0, 1000, 2000]) opened = recordFailure(settings, NO_RESPONSE, at + offset);
  return opened;
}

describe('the notice of a breaker opened by no-response failures, with OMC_JEV_BREAKER_TIMEOUT_LOW=1', () => {
  it('stays silent for three no-response failures within a minute, and is shown without the flag', () => {
    const quiet = settingsWith(true);
    expect(noResponseBurst(quiet, T0)).toMatchObject({ reason: 'no-response', until: T0 + 2000 + MINUTE });
    expect(claimOutageNotice(quiet, 'session-a', readBreaker(quiet, T0 + 2000), T0 + 2000)).toBeUndefined();

    const plain = settingsWith(false);
    noResponseBurst(plain, T0);
    const breaker = readBreaker(plain, T0 + 2000);
    expect(claimOutageNotice(plain, 'session-a', breaker, T0 + 2000)).toBe(outageMessage(breaker));
  });

  it('is shown once an outage of no-response failures has lasted more than ten minutes', () => {
    const settings = settingsWith(true);
    // Bursts five minutes apart: each one opens after the previous breaker has closed, and openings less than 15 minutes apart
    // are one outage, so the bursts keep the start of the first one. (Closer bursts would also count the failures of the one before.)
    for (const minutes of [0, 5, 10]) noResponseBurst(settings, T0 + minutes * MINUTE);
    const now = T0 + 10 * MINUTE + 2000;
    const breaker = readBreaker(settings, now);
    expect(breaker).toMatchObject({ reason: 'no-response', since: T0 + 2000, until: now + MINUTE });
    expect(claimOutageNotice(settings, 'session-b', breaker, now)).toBe(outageMessage(breaker));
  });

  it('starts a new outage when the next opening comes more than 15 minutes after the previous breaker closed', () => {
    const settings = settingsWith(true);
    noResponseBurst(settings, T0);
    // The first breaker closes at T0 + 2 s + 1 min; a gap of 15 minutes or more after that is a new outage.
    const at = T0 + 20 * MINUTE;
    noResponseBurst(settings, at);
    const now = at + 2000;
    expect(readBreaker(settings, now)).toMatchObject({ reason: 'no-response', since: now, until: now + MINUTE });
  });

  it('keeps the reason of an open http-429 breaker that a no-response failure extends', () => {
    const settings = settingsWith(true);
    recordFailure(settings, { reason: 'http-429', opens: true, seconds: 60 }, T0);
    noResponseBurst(settings, T0 + 10_000);
    const now = T0 + 12_000;
    const breaker = readBreaker(settings, now);
    expect(breaker).toMatchObject({ reason: 'http-429', until: T0 + 12_000 + MINUTE });
    expect(claimOutageNotice(settings, 'session-c', breaker, now)).toBe(outageMessage(breaker));
    expect(outageMessage(breaker)).toContain('(HTTP 429)');
  });
});

describe('the openings log of recordFailure, with OMC_JEV_BREAKER_TIMEOUT_LOW=1', () => {
  it('writes one row with the http-429 reason when the flag is set, and no row without it', () => {
    const on = settingsWith(true);
    const off = settingsWith(false);
    const failure = { reason: 'http-429', opens: true, seconds: 60 };
    recordFailure(on, failure, T0);
    recordFailure(off, failure, T0);

    const rows = (settings) => (existsSync(openingsDirOf(settings)) ? readdirSync(openingsDirOf(settings)) : []);
    expect(rows(on)).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(openingsDirOf(on), rows(on)[0]), 'utf8'))).toMatchObject({ ts: T0, reason: 'http-429', seconds: 60 });
    expect(rows(off)).toEqual([]);
  });
});
