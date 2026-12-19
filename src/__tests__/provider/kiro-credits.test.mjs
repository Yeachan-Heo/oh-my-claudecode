/* global process */
// Kiro credits of the accounts (GetUsageLimits): the reading of the answer, the request, the switch, the usage source of the
// account ranking, and the status command that shows the credits. The fetch is replaced in-process; no key leaves the test.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'provider');
const credits = require(join(SCRIPTS, 'lib', 'kiro-credits.cjs'));
const accounts = require(join(SCRIPTS, 'lib', 'accounts.cjs'));
const { loadProfile } = require(join(SCRIPTS, 'lib', 'profile.cjs'));
const status = require(join(SCRIPTS, 'provider-accounts.cjs'));

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const RESET_2027 = 1798761600; // 2027-01-01T00:00:00Z, epoch seconds as GetUsageLimits sends them
const FEB_2027 = 1801440000; // 2027-02-01T00:00:00Z
const EXPIRED = 1780000000; // 2026-05-28, before NOW
const MODEL = { id: 'acme-kiro-auto', wireApi: 'kiro' };

// A GetUsageLimits answer. The plan has `plan` credits, `used` of them spent. `bonus` adds an active bonus grant. `cap` is the
// overage cap (0 = overage off) and `overage` the overage spent. An expired add-on and an inactive bonus are always present.
function answer({ plan = 100, used = 0, bonus = false, cap = 0, overage = 0 } = {}) {
  const bonuses = [
    { status: 'INACTIVE', displayName: 'Old bonus', currentUsage: 0, usageLimit: 9, expiresAt: FEB_2027 },
  ];
  if (bonus) bonuses.push({ status: 'ACTIVE', displayName: 'Welcome bonus', currentUsage: 5, usageLimit: 20, expiresAt: FEB_2027 });
  return {
    subscriptionInfo: { subscriptionTitle: 'KIRO PRO' },
    usageBreakdownList: [{
      resourceType: 'CREDIT',
      displayNamePlural: 'Credits',
      currentUsage: used,
      usageLimit: plan,
      nextDateReset: RESET_2027,
      bonuses,
      addOnMetadata: { addOns: [{ currentUsage: 1, usageLimit: 10, expiresAt: EXPIRED }] },
      currentOverages: overage,
      overageCap: cap,
    }],
    overageConfiguration: { overageStatus: cap > 0 ? 'ENABLED' : 'DISABLED' },
  };
}

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });

// A Kiro profile whose accounts have the given ids; each key is a file that holds "ksk_<id>_test".
function kiroFixture(dir, ids) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const list = ids.map((id) => {
    const file = join(dir, `key-${id}`);
    writeFileSync(file, `ksk_${id}_test\n`, { mode: 0o600 });
    return { id, label: `label-${id}`, type: 'api-key', key: { file } };
  });
  const { env } = writeProfile(dir, {
    apiKey: undefined,
    baseUrl: 'https://runtime.us-east-1.kiro.dev/',
    models: { opus: MODEL, sonnet: MODEL, haiku: MODEL, default: 'sonnet' },
    accounts: list,
    accountPool: { enabled: true },
  });
  return { env: { ...env, OMC_KIRO: '1' } };
}

describe.skipIf(process.platform === 'win32')('Kiro credits', () => {
  let tmp;
  let realFetch;
  beforeAll(() => {
    tmp = makeTmp('provider-kiro-credits-');
    realFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // Answers GetUsageLimits per key: answers[key] is the body; every request is recorded.
  function fakeUsage(answers) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      const key = init.headers.authorization.replace('Bearer ', '');
      return reply(200, answers[key]);
    };
    return calls;
  }

  it('reads the plan credits with their reset, the active bonus grants and the overage; expired and inactive grants are left out', () => {
    const usage = credits.parseUsage(answer({ plan: 100, used: 0, bonus: true, cap: 50, overage: 3 }), NOW);
    expect(usage.plan).toEqual({ used: 0, limit: 100, resetAt: RESET_2027 * 1000 });
    expect(usage.bonuses).toEqual([{ label: 'Welcome bonus', used: 5, limit: 20, expiresAt: FEB_2027 * 1000 }]);
    expect(usage.addOns).toEqual([]);
    expect(usage.overage).toEqual({ used: 3, cap: 50 });
  });

  it('asks GetUsageLimits on the management host of the region, with the key only in the Authorization header', async () => {
    const calls = fakeUsage({ ksk_key_test: answer({ plan: 100 }) });
    const usage = await credits.fetchUsage('us-east-1', 'ksk_key_test', { now: NOW });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://management.us-east-1.kiro.dev/');
    expect(calls[0].init.headers['x-amz-target']).toBe('AmazonCodeWhispererService.GetUsageLimits');
    expect(calls[0].init.headers.authorization).toBe('Bearer ksk_key_test');
    expect(JSON.parse(calls[0].init.body)).toEqual({ origin: 'KIRO_CLI', resourceType: 'AGENTIC_REQUEST' });
    expect(usage.plan.limit).toBe(100);
  });

  it('a refused answer is an error that names the status and never the key', async () => {
    globalThis.fetch = async () => reply(403, {});
    const error = await credits.fetchUsage('us-east-1', 'ksk_secret_value', { now: NOW }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('403');
    expect(error.message).not.toContain('ksk_secret_value');
  });

  it('the credits are read only with OMC_KIRO=1 on a profile with a Kiro model', async () => {
    const kiro = kiroFixture(join(tmp.dir, 'switch-kiro'), ['a']);
    const calls = fakeUsage({ ksk_a_test: answer() });
    expect(await credits.loadCredits(loadProfile(kiro.env).profile, { ...kiro.env, OMC_KIRO: '' })).toBeNull();
    const plain = writeProfile(join(tmp.dir, 'switch-plain'), {});
    expect(await credits.loadCredits(loadProfile({ ...plain.env, OMC_KIRO: '1' }).profile, { ...plain.env, OMC_KIRO: '1' })).toBeNull();
    expect(calls).toHaveLength(0);
    expect(await credits.loadCredits(loadProfile(kiro.env).profile, kiro.env)).toBeInstanceOf(Map);
    expect(calls).toHaveLength(1);
  });

  it('ranks an account with prepaid credits before one with only overage, even when the overage account is listed first', async () => {
    const f = kiroFixture(join(tmp.dir, 'ranking'), ['over', 'credit']);
    fakeUsage({
      ksk_over_test: answer({ plan: 100, used: 100, cap: 50, overage: 4 }),
      ksk_credit_test: answer({ plan: 100, used: 0 }),
    });
    const profile = loadProfile(f.env).profile;
    const found = await credits.loadCredits(profile, f.env);
    const usageSource = credits.usageSource(found);
    expect(usageSource('over')).toBe(1);
    expect(usageSource('credit')).toBe(0);
    // Both accounts are unknown to the usage table, so without the source the list order decides: over is first.
    expect(accounts.select(profile, f.env, { session: 'plain', now: NOW }).account).toBe('over');
    expect(accounts.select(profile, f.env, { session: 'ranked', now: NOW, usageSource })).toEqual({ ok: true, account: 'credit', reason: 'first' });
  });

  it('status prints the plan credits with their reset date and the overage of each Kiro account, and no key', async () => {
    const f = kiroFixture(join(tmp.dir, 'status'), ['alpha']);
    fakeUsage({ ksk_alpha_test: answer({ plan: 100, used: 0, cap: 50, overage: 2 }) });
    const written = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    try {
      expect(await status.main(['status'], f.env)).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const text = written.join('');
    expect(text).toMatch(/alpha\s+plan\s+0\s+100\s+2027-01-01T00:00:00\.000Z/);
    expect(text).toMatch(/alpha\s+overage\s+2\s+50\s+/);
    expect(text).not.toContain('ksk_');
  });
});
