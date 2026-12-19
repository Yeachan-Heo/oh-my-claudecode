/* global process */
// Ranking of the account pool for a session that starts, or whose account is benched: the preference list with a usage
// threshold, the balanced and earliest-reset modes, the bench tie-break, and the usage read from answer headers. The
// usage values are written through markSuccess; the header names come from the table in the library, or from a recording
// of the owner's probe when one is in the fixtures. Nothing here opens a network connection or reads a key.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const accounts = require(join(LIB, 'accounts.cjs'));
const { loadProfile } = require(join(LIB, 'profile.cjs'));

const HOUR = 3600_000;
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);
const RECORDING = fileURLToPath(new URL('./fixtures/answer-headers.jsonl', import.meta.url));

const account = (id, extra = {}) => ({ id, label: `label-${id}`, type: 'api-key', key: { env: `KEY_${id.toUpperCase()}` }, ...extra });

// A profile whose pool is the given accounts; the pool settings are the defaults unless overridden.
function fixture(dir, list, accountPool = {}) {
  mkdirSync(dir, { recursive: true });
  const { env } = writeProfile(dir, { apiKey: undefined, accounts: list, accountPool });
  return { dir, env, profile: loadProfile(env).profile };
}

describe.skipIf(process.platform === 'win32')('account pool ranking', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-accounts-ranking-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('balanced takes the account with the lowest recorded usage: 10 %, 60 % and unknown give 10 %', () => {
    const f = fixture(join(tmp.dir, 'balanced'), [account('a'), account('b'), account('c')]);
    accounts.markSuccess(f.profile, f.env, { account: 'a', usedPercent: 60, now: T0 });
    accounts.markSuccess(f.profile, f.env, { account: 'b', usedPercent: 10, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 })).toEqual({ ok: true, account: 'b', reason: 'first' });
  });

  it('an unknown usage does not count as full: it beats an account at 90 %', () => {
    const f = fixture(join(tmp.dir, 'unknown'), [account('a'), account('b')]);
    accounts.markSuccess(f.profile, f.env, { account: 'b', usedPercent: 90, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 }).account).toBe('a');
  });

  it('an account over its own threshold drops behind the others: 80 % against a threshold of 75 % is last', () => {
    const f = fixture(join(tmp.dir, 'threshold'), [account('a', { maxUsedPercent: 75 }), account('b')]);
    accounts.markSuccess(f.profile, f.env, { account: 'a', usedPercent: 80, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 }).account).toBe('b');
    // The same account is still chosen when it is the only free one.
    accounts.markFailure(f.profile, f.env, { account: 'b', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's2', now: T0 }).account).toBe('a');
  });

  it('earliest-reset takes the account whose reset comes first, where balanced takes the one with less usage', () => {
    const list = [account('a'), account('b')];
    const balanced = fixture(join(tmp.dir, 'mode-balanced'), list);
    const earliest = fixture(join(tmp.dir, 'mode-reset'), list, { ranking: 'earliest-reset' });
    for (const f of [balanced, earliest]) {
      accounts.markSuccess(f.profile, f.env, { account: 'a', usedPercent: 10, resetAt: T0 + 5 * HOUR, now: T0 });
      accounts.markSuccess(f.profile, f.env, { account: 'b', usedPercent: 60, resetAt: T0 + HOUR, now: T0 });
    }
    expect(accounts.select(balanced.profile, balanced.env, { session: 's1', now: T0 }).account).toBe('a');
    expect(accounts.select(earliest.profile, earliest.env, { session: 's1', now: T0 }).account).toBe('b');
  });

  it('a session keeps its account in 100 selections while the account is free', () => {
    const f = fixture(join(tmp.dir, 'sticky'), [account('a'), account('b')]);
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', usedPercent: 10, now: T0 });
    accounts.markSuccess(f.profile, f.env, { account: 'b', usedPercent: 5, now: T0 });
    for (let i = 0; i < 100; i += 1) {
      expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + i })).toEqual({ ok: true, account: 'a', reason: 'sticky' });
    }
  });

  it('the preference list comes before the ranking: priority 1 wins over less usage at priority 2', () => {
    const f = fixture(join(tmp.dir, 'priority'), [account('a', { priority: 2 }), account('b', { priority: 1 })]);
    accounts.markSuccess(f.profile, f.env, { account: 'a', usedPercent: 5, now: T0 });
    accounts.markSuccess(f.profile, f.env, { account: 'b', usedPercent: 90, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 }).account).toBe('b');
  });

  it('without usage, equal priority goes to the account whose bench ended earliest, not to the first one in the list', () => {
    // y is listed first and its bench ended later than x's: only the bench order can pick x.
    const f = fixture(join(tmp.dir, 'bench-tie'), [account('y', { priority: 1 }), account('x', { priority: 1 }), account('z', { priority: 2 })]);
    accounts.markFailure(f.profile, f.env, { account: 'y', reason: 'quota', resetAt: T0 + 2 * HOUR, now: T0 });
    accounts.markFailure(f.profile, f.env, { account: 'x', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    const later = T0 + 3 * HOUR;
    expect(accounts.select(f.profile, f.env, { session: 's1', now: later }).account).toBe('x');
  });

  it('without usage, equal priority: a benched-before account goes before one that was never benched, even when that one is listed first', () => {
    const f = fixture(join(tmp.dir, 'bench-never'), [account('never', { priority: 1 }), account('before', { priority: 1 })]);
    accounts.markFailure(f.profile, f.env, { account: 'before', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + 2 * HOUR }).account).toBe('before');
  });

  it('a stored usage whose reset has passed is unknown, not the last reading: 95 % from an expired window does not hold a back behind b at 60 %', () => {
    const f = fixture(join(tmp.dir, 'stale-usage'), [account('a'), account('b')]);
    accounts.markSuccess(f.profile, f.env, { account: 'a', usedPercent: 95, resetAt: T0 - HOUR, now: T0 - 2 * HOUR });
    accounts.markSuccess(f.profile, f.env, { account: 'b', usedPercent: 60, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 }).account).toBe('a');
  });

  it('the ranking mode is a pool setting: balanced by default, and only the two named modes are accepted', () => {
    const f = fixture(join(tmp.dir, 'mode-setting'), [account('a')]);
    expect(f.profile.accountPool.ranking).toBe('balanced');
    const bad = writeProfile(join(tmp.dir, 'mode-bad'), { apiKey: undefined, accounts: [account('a')], accountPool: { ranking: 'lru' } });
    expect(() => loadProfile(bad.env)).toThrow();
  });

  it('a usage source ranks the accounts it prefers first, before the ranking mode: they beat an account with less usage', () => {
    const f = fixture(join(tmp.dir, 'usage-source'), [account('a'), account('b')]);
    accounts.markSuccess(f.profile, f.env, { account: 'a', usedPercent: 5, now: T0 });
    accounts.markSuccess(f.profile, f.env, { account: 'b', usedPercent: 60, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 }).account).toBe('a');
    const preferB = (id) => (id === 'b' ? 0 : 1);
    expect(accounts.select(f.profile, f.env, { session: 's2', now: T0, usageSource: preferB })).toEqual({ ok: true, account: 'b', reason: 'first' });
  });

  it('usage is read from the header names of the table; a header missing from the table gives no usage', () => {
    const table = { percent: 'x-test-percent', resetAt: 'x-test-reset' };
    expect(accounts.usageFromHeaders({ 'x-test-percent': '42', 'x-test-reset': '1786000000' }, table)).toEqual({
      usedPercent: 42,
      resetAt: 1786000000000,
    });
    expect(accounts.usageFromHeaders({ 'x-test-percent': '150' }, table)).toEqual({ usedPercent: undefined, resetAt: undefined });
    expect(accounts.usageFromHeaders({ 'anthropic-ratelimit-unified-status': 'allowed' })).toEqual({
      usedPercent: undefined,
      resetAt: undefined,
    });
  });

  // The recording is the owner's probe output (one row per answer, with responseHeaders). Without it the usage names stay
  // null and this check is skipped.
  it.skipIf(!existsSync(RECORDING))('every header name in the usage table appears in the recorded answers', () => {
    const names = new Set();
    for (const line of readFileSync(RECORDING, 'utf8').split('\n').filter(Boolean)) {
      for (const name of Object.keys(JSON.parse(line).responseHeaders ?? {})) names.add(name);
    }
    const used = Object.values(accounts.USAGE_HEADERS).filter(Boolean);
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(names.has(name), name).toBe(true);
  });
});
