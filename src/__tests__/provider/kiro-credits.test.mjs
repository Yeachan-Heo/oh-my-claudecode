/* global process */
// Kiro credits of the accounts (GetUsageLimits): the reading of the answer, the request, the switch, and the status command
// that shows the credits. The fetch is replaced in-process; no key leaves the test.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'provider');
const credits = require(join(SCRIPTS, 'lib', 'kiro-credits.cjs'));
const { loadProfile } = require(join(SCRIPTS, 'lib', 'profile.cjs'));
const status = require(join(SCRIPTS, 'provider-accounts.cjs'));

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const RESET_2027 = 1798761600; // 2027-01-01T00:00:00Z, epoch seconds as GetUsageLimits sends them
const FEB_2027 = 1801440000; // 2027-02-01T00:00:00Z
const EXPIRED = 1780000000; // 2026-05-28, before NOW
const MODEL = { id: 'acme-kiro-auto', wireApi: 'kiro' };

// A GetUsageLimits answer. The plan has `plan` credits, `used` of them spent. `bonus` adds an active bonus grant. `cap` is the
// overage cap (0 = overage off) and `overage` the overage spent. An expired add-on and an inactive bonus are always present; `addOn` adds an active add-on.
function answer({ plan = 100, used = 0, bonus = false, addOn = false, cap = 0, overage = 0 } = {}) {
  const bonuses = [
    { status: 'INACTIVE', displayName: 'Old bonus', currentUsage: 0, usageLimit: 9, expiresAt: FEB_2027 },
  ];
  if (bonus) bonuses.push({ status: 'ACTIVE', displayName: 'Welcome bonus', currentUsage: 5, usageLimit: 20, expiresAt: FEB_2027 });
  const addOns = [{ currentUsage: 1, usageLimit: 10, expiresAt: EXPIRED }];
  if (addOn) addOns.push({ displayName: 'Trial add-on', currentUsage: 1, usageLimit: 10, expiresAt: FEB_2027 });
  return {
    subscriptionInfo: { subscriptionTitle: 'KIRO PRO' },
    usageBreakdownList: [{
      resourceType: 'CREDIT',
      displayNamePlural: 'Credits',
      currentUsage: used,
      usageLimit: plan,
      nextDateReset: RESET_2027,
      bonuses,
      addOnMetadata: { addOns },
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

  it('reads an active add-on and an active bonus, and reads no overage while the cap is 0', () => {
    const usage = credits.parseUsage(answer({ plan: 100, bonus: true, addOn: true, cap: 0 }), NOW);
    expect(usage.bonuses).toEqual([{ label: 'Welcome bonus', used: 5, limit: 20, expiresAt: FEB_2027 * 1000 }]);
    expect(usage.addOns).toEqual([{ label: 'Trial add-on', used: 1, limit: 10, expiresAt: FEB_2027 * 1000 }]);
    expect(usage.overage).toBeNull();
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

  // The text status writes to stdout; the call must succeed.
  async function captureStdout(args, env) {
    const written = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    try {
      expect(await status.main(args, env)).toBe(0);
    } finally {
      spy.mockRestore();
    }
    return written.join('');
  }

  it('status lists the bonus and add-on rows of an account with their names, and no overage row while the cap is 0', async () => {
    const f = kiroFixture(join(tmp.dir, 'status-rows'), ['gamma']);
    fakeUsage({ ksk_gamma_test: answer({ plan: 100, bonus: true, addOn: true }) });
    const json = JSON.parse(await captureStdout(['status', '--json'], f.env));
    expect(json.credits).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'gamma', bucket: 'bonus', used: 5, limit: 20, name: 'Welcome bonus' }),
      expect.objectContaining({ id: 'gamma', bucket: 'add-on', used: 1, limit: 10, name: 'Trial add-on' }),
    ]));
    expect(json.credits.some((row) => row.bucket === 'overage')).toBe(false);
  });

  it('an account whose credits cannot be read is named as an error while the other keeps its rows, in text and in --json', async () => {
    const f = kiroFixture(join(tmp.dir, 'partial'), ['delta', 'epsilon']);
    globalThis.fetch = async (url, init) => (init.headers.authorization === 'Bearer ksk_epsilon_test' ? reply(403, {}) : reply(200, answer({ plan: 100 })));
    const text = await captureStdout(['status'], f.env);
    expect(text).toMatch(/delta\s+plan\s+0\s+100\s+2027-01-01T00:00:00\.000Z/);
    expect(text).toContain('credits of epsilon unavailable: Kiro GetUsageLimits answered 403');
    expect(text).not.toContain('ksk_');
    const json = JSON.parse(await captureStdout(['status', '--json'], f.env));
    expect(json.credits.map((row) => row.id)).toEqual(['delta']);
    expect(json.creditErrors.map((entry) => entry.id)).toEqual(['epsilon']);
    expect(json.creditErrors[0].error).toContain('403');
  });
});
