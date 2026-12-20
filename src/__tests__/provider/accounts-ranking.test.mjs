/* global process */
// Ranking of the account pool for a session that starts, or whose account is benched: the preference list (priority), then the bench order
// (the account whose last bench ended first), then the list order. The pool keeps no usage of the accounts: the ranking mode and the usage
// threshold of an account were removed with the answer headers they read. Nothing here opens a network connection or reads a key.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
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

  it('the preference list comes first: priority 1 wins over priority 2 whatever the list order', () => {
    const f = fixture(join(tmp.dir, 'priority'), [account('a', { priority: 2 }), account('b', { priority: 1 })]);
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 })).toEqual({ ok: true, account: 'b', reason: 'first' });
  });

  it('without a bench, equal priority keeps the list order', () => {
    const f = fixture(join(tmp.dir, 'list-order'), [account('a'), account('b')]);
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 })).toEqual({ ok: true, account: 'a', reason: 'first' });
  });

  it('a session keeps its account in 100 selections while the account is free', () => {
    const f = fixture(join(tmp.dir, 'sticky'), [account('a'), account('b')]);
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', now: T0 });
    for (let i = 0; i < 100; i += 1) {
      expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + i })).toEqual({ ok: true, account: 'a', reason: 'sticky' });
    }
  });

  it('without a bench, equal priority goes to the account whose bench ended earliest, not to the first one in the list', () => {
    // y is listed first and its bench ended later than x's: only the bench order can pick x.
    const f = fixture(join(tmp.dir, 'bench-tie'), [account('y', { priority: 1 }), account('x', { priority: 1 }), account('z', { priority: 2 })]);
    accounts.markFailure(f.profile, f.env, { account: 'y', reason: 'quota', resetAt: T0 + 2 * HOUR, now: T0 });
    accounts.markFailure(f.profile, f.env, { account: 'x', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    const later = T0 + 3 * HOUR;
    expect(accounts.select(f.profile, f.env, { session: 's1', now: later }).account).toBe('x');
  });

  it('without a bench, equal priority: a benched-before account goes before one that was never benched, even when that one is listed first', () => {
    const f = fixture(join(tmp.dir, 'bench-never'), [account('never', { priority: 1 }), account('before', { priority: 1 })]);
    accounts.markFailure(f.profile, f.env, { account: 'before', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + 2 * HOUR }).account).toBe('before');
  });

  it('the usage ranking is gone: the ranking key is ignored with a warning and not kept', () => {
    const warnings = [];
    const removed = writeProfile(join(tmp.dir, 'mode-removed'), { apiKey: undefined, accounts: [account('a')], accountPool: { ranking: 'earliest-reset' } });
    const { profile } = loadProfile(removed.env, { onWarning: (text) => warnings.push(text) });
    expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining('accountPool.ranking')]));
    expect(profile.accountPool.ranking).toBeUndefined();
  });

  it('the usage threshold is gone: an account with maxUsedPercent does not load', () => {
    const removed = writeProfile(join(tmp.dir, 'threshold-removed'), { apiKey: undefined, accounts: [account('a', { maxUsedPercent: 75 })] });
    expect(() => loadProfile(removed.env)).toThrow(/maxUsedPercent/);
  });
});
