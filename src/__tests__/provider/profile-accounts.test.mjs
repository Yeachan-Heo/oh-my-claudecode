/* global process */
// Account pool entries of the provider profile: the accounts list, strict entry validation, the migration of the
// single apiKey, the test-only key file override, the accountPool defaults, and the consumers that read account keys
// (the guard patterns and the key helper). Key values are fixtures; nothing here opens a network connection.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createRequire } from 'node:module';
import { makeTmp, fakeKeyFile, runNode, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const profile = require('../../../scripts/provider/lib/profile.cjs');
const settings = require('../../../scripts/provider/lib/settings.cjs');
const HELPER = fileURLToPath(new URL('../../../scripts/provider/provider-key-helper.cjs', import.meta.url));
const LOOPBACK = 'http://127.0.0.1:1';

function codeOf(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return { code: error.code, exit: error.exit, message: error.message };
  }
}

// A profiles file of the placeholder provider "acme" whose apiKey is replaced by the given accounts list.
function writeAccounts(dir, accounts) {
  const { file, env } = writeProfile(dir);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  delete doc.profiles.acme.apiKey;
  doc.profiles.acme.accounts = accounts;
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  return { file, env };
}

const account = (id, key, extra = {}) => ({ id, label: `label of ${id}`, type: 'api-key', key, ...extra });

describe.skipIf(process.platform === 'win32')('provider profile accounts', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-accounts-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('2 accounts load in file order, each with its own key source and type', () => {
    const dir = join(tmp.dir, 'two');
    const a = fakeKeyFile(join(dir, 'ka'), 'FAKE-KEY-A-0123456789');
    const b = fakeKeyFile(join(dir, 'kb'), 'FAKE-KEY-B-0123456789');
    const { env } = writeAccounts(join(dir, 'cfg'), [account('first', { file: a }), account('second', { file: b }, { type: 'oauth-token' })]);
    const loaded = profile.loadProfile(env).profile;
    expect(profile.accountsOf(loaded).map((entry) => entry.id)).toEqual(['first', 'second']);
    expect(profile.accountsOf(loaded)[1]).toMatchObject({ type: 'oauth-token', key: { file: b } });
  });

  it('accountPool.transport takes gateway (default) or process, and another value is a bad_field error that names the field', () => {
    const dir = join(tmp.dir, 'transport');
    const k = fakeKeyFile(join(dir, 'k'));
    const { file, env } = writeAccounts(join(dir, 'cfg'), [account('a', { file: k }, { type: 'oauth-token' })]);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.acme.accountPool = { enabled: true, transport: 'process' };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    expect(profile.loadProfile(env).profile.accountPool.transport).toBe('process');
    doc.profiles.acme.accountPool = { enabled: true, transport: 'tunnel' };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accountPool.transport');
  });

  it('the process transport takes oauth-token accounts only: an api-key account in the pool is a bad_field error that names it', () => {
    const dir = join(tmp.dir, 'transport-key');
    const oauth = fakeKeyFile(join(dir, 'oauth'));
    const apiKey = fakeKeyFile(join(dir, 'api'));
    const { file, env } = writeAccounts(join(dir, 'cfg'), [account('main', { file: oauth }, { type: 'oauth-token' }), account('spare', { file: apiKey }, { type: 'api-key' })]);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.acme.accountPool = { enabled: true, transport: 'process' };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('oauth-token');
    expect(result.message).toContain('spare');
    doc.profiles.acme.accountPool = { enabled: true, transport: 'gateway' };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    expect(profile.loadProfile(env).profile.accountPool.transport).toBe('gateway');
  });

  it('a duplicate account id is a bad_field error with exit 2 that names the field', () => {
    const dir = join(tmp.dir, 'dup');
    const k = fakeKeyFile(join(dir, 'k'));
    const { env } = writeAccounts(join(dir, 'cfg'), [account('same', { file: k }), account('same', { file: k })]);
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accounts.1.id');
  });

  it('an account with two key sources is a bad_field error with exit 2 that names the key field', () => {
    const dir = join(tmp.dir, 'two-sources');
    const k = fakeKeyFile(join(dir, 'k'));
    const { env } = writeAccounts(join(dir, 'cfg'), [account('both', { file: k, env: 'ACME_FIXTURE_KEY' })]);
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accounts.0.key');
  });

  it('an unknown field in an account entry is an error with exit 2 that names the field', () => {
    const dir = join(tmp.dir, 'unknown-field');
    const k = fakeKeyFile(join(dir, 'k'));
    const { env } = writeAccounts(join(dir, 'cfg'), [account('typo', { file: k }, { prioriy: 1 })]);
    const warnings = [];
    const result = codeOf(() => profile.loadProfile(env, { onWarning: (text) => warnings.push(text) }));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accounts.0.prioriy');
    expect(warnings).toEqual([]);
  });

  it('a missing required account field (type) is an error with exit 2 that names the field', () => {
    const dir = join(tmp.dir, 'no-type');
    const k = fakeKeyFile(join(dir, 'k'));
    const entry = account('untyped', { file: k });
    delete entry.type;
    const { env } = writeAccounts(join(dir, 'cfg'), [entry]);
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accounts.0.type');
  });

  it('an error message never carries the key file path, even when the path is in the same entry', () => {
    const dir = join(tmp.dir, 'marker-path');
    const k = fakeKeyFile(join(dir, 'secret-path-marker'));
    const { env } = writeAccounts(join(dir, 'cfg'), [account('leaky', { file: k }, { nickname: 'x' })]);
    const result = codeOf(() => profile.loadProfile(env));
    expect(result.code).toBe('bad_field');
    expect(result.message.includes('secret-path-marker')).toBe(false);
    expect(result.message.includes(k)).toBe(false);
  });

  it('a profile with the old apiKey gets a pool of 1 account with id default', () => {
    const dir = join(tmp.dir, 'legacy');
    const { env, profile: raw } = writeProfile(dir);
    const accounts = profile.accountsOf(profile.loadProfile(env).profile);
    expect(accounts).toEqual([{ id: 'default', label: 'default', type: 'api-key', key: { file: raw.apiKey.file } }]);
  });

  it('accounts together with the old apiKey is a bad_field error with exit 2', () => {
    const dir = join(tmp.dir, 'both-shapes');
    const k = fakeKeyFile(join(dir, 'k'));
    const { file, env } = writeAccounts(join(dir, 'cfg'), [account('only', { file: k })]);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.acme.apiKey = { file: k };
    writeFileSync(file, JSON.stringify(doc));
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('apiKey');
  });

  it('OMC_PROVIDER_API_KEY_FILE still gives a pool of 1 account, whatever the file lists', () => {
    const dir = join(tmp.dir, 'override');
    const k1 = fakeKeyFile(join(dir, 'k1'));
    const k2 = fakeKeyFile(join(dir, 'k2'));
    const k3 = fakeKeyFile(join(dir, 'k3'));
    const { env } = writeAccounts(join(dir, 'cfg'), [account('a', { file: k1 }), account('b', { file: k2 })]);
    const loaded = profile.loadProfile({ ...env, OMC_PROVIDER_BASE_URL: LOOPBACK, OMC_PROVIDER_API_KEY_FILE: k3 }).profile;
    expect(profile.accountsOf(loaded)).toEqual([{ id: 'default', label: 'default', type: 'api-key', key: { file: k3 } }]);
  });

  it('accountPool takes the neutral defaults when the profile has no accountPool object; the pool switch is off', () => {
    const { env } = writeAccounts(join(tmp.dir, 'pool-defaults'), [account('a', { file: fakeKeyFile(join(tmp.dir, 'pool-defaults', 'k')) })]);
    expect(profile.loadProfile(env).profile.accountPool).toEqual({
      enabled: false,
      transport: 'gateway',
      ranking: 'balanced',
      quotaRetryAfterSeconds: 60,
      quotaBodyPatterns: [],
      throttleBenchAfter: 3,
      maxConcurrencyPerAccount: 16,
      sessionTtlDays: 14,
      journalMaxBytes: 8 * 1024 * 1024,
      sharedDir: null,
      fallbackProfile: null,
      fallbackOnOutage: false,
    });
  });

  it('the guard protects the key file of every account', () => {
    const dir = join(tmp.dir, 'guard');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keyA = join(dir, 'key-alpha.secret');
    const keyB = join(dir, 'key-beta.secret');
    writeFileSync(keyA, 'FAKE-KEY-A-0123456789\n', { mode: 0o600 });
    writeFileSync(keyB, 'FAKE-KEY-B-0123456789\n', { mode: 0o600 });
    const { env } = writeAccounts(join(dir, 'cfg'), [account('alpha', { file: keyA }), account('beta', { file: keyB })]);
    const loaded = profile.loadProfile(env).profile;
    const guard = JSON.parse(settings.guardEnv(loaded));
    const matches = (command) => guard.extraProtectedPatterns.some((pattern) => new RegExp(pattern).test(command));
    expect(matches(`cat ${basename(keyA)}`)).toBe(true);
    expect(matches(`cat ${basename(keyB)}`)).toBe(true);
    expect(matches('cat unrelated.txt')).toBe(false);
  });

  it('the key helper with --account prints the key of that account, and without it the first account', () => {
    const dir = join(tmp.dir, 'helper');
    const a = fakeKeyFile(join(dir, 'ka'), 'FAKE-KEY-A-0123456789');
    const b = fakeKeyFile(join(dir, 'kb'), 'FAKE-KEY-B-0123456789');
    const { env } = writeAccounts(join(dir, 'cfg'), [account('first', { file: a }), account('second', { file: b })]);
    const second = runNode(HELPER, ['--profile', 'acme', '--account', 'second'], { env });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toBe('FAKE-KEY-B-0123456789');
    const first = runNode(HELPER, ['--profile', 'acme'], { env });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toBe('FAKE-KEY-A-0123456789');
    const unknown = runNode(HELPER, ['--profile', 'acme', '--account', 'nobody'], { env });
    expect(unknown.status).toBe(2);
    expect(unknown.stdout).toBe('');
  });

  // The profile "acme" with the given accountPool, and a copy "backup" of it with the given accountPool.
  function withFallback(dir, accountPool, backupPool = { enabled: true }) {
    const k = fakeKeyFile(join(dir, 'k'));
    const { file, env } = writeAccounts(join(dir, 'cfg'), [account('only', { file: k })]);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.acme.accountPool = accountPool;
    doc.profiles.backup = { ...JSON.parse(JSON.stringify(doc.profiles.acme)), accountPool: backupPool };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    return env;
  }

  it('a fallbackProfile that names another defined profile without a fallback loads and is kept', () => {
    const env = withFallback(join(tmp.dir, 'fallback-ok'), { enabled: true, fallbackProfile: 'backup' });
    expect(profile.loadProfile(env).profile.accountPool.fallbackProfile).toBe('backup');
  });

  it('a fallbackProfile that names no defined profile is a bad_field error with exit 2 that names the field', () => {
    const env = withFallback(join(tmp.dir, 'fallback-unknown'), { enabled: true, fallbackProfile: 'nobody' });
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accountPool.fallbackProfile');
  });

  it('a fallbackProfile that names the profile itself is a bad_field error', () => {
    const env = withFallback(join(tmp.dir, 'fallback-self'), { enabled: true, fallbackProfile: 'acme' });
    expect(codeOf(() => profile.loadProfile(env))).toMatchObject({ code: 'bad_field', exit: 2 });
  });

  it('a fallbackProfile is a bad_field error when the profile has no account pool', () => {
    const env = withFallback(join(tmp.dir, 'fallback-disabled'), { enabled: false, fallbackProfile: 'backup' });
    expect(codeOf(() => profile.loadProfile(env))).toMatchObject({ code: 'bad_field', exit: 2 });
  });

  it('a fallbackProfile that names a profile with the account pool off is a bad_field error', () => {
    const env = withFallback(join(tmp.dir, 'fallback-target-off'), { enabled: true, fallbackProfile: 'backup' }, { enabled: false });
    expect(codeOf(() => profile.loadProfile(env))).toMatchObject({ code: 'bad_field', exit: 2 });
  });

  it('a fallback profile that has a fallback of its own is a bad_field error (no chains)', () => {
    const env = withFallback(join(tmp.dir, 'fallback-chain'), { enabled: true, fallbackProfile: 'backup' }, { enabled: true, fallbackProfile: 'acme' });
    expect(codeOf(() => profile.loadProfile(env))).toMatchObject({ code: 'bad_field', exit: 2 });
  });

  it('apiKey none on an account with accountPool.enabled is a bad_field error with exit 2 that names the accounts field (the pool needs a key for each account)', () => {
    const dir = join(tmp.dir, 'none-pool');
    const { file, env } = writeAccounts(dir, [account('only', { none: true })]);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.acme.baseUrl = LOOPBACK;
    doc.profiles.acme.accountPool = { enabled: true };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accounts');
  });

  it('a fallback profile with a keyless account is a bad_field error with exit 2 that names fallbackProfile (the fallback pool needs a key)', () => {
    const env = withFallback(join(tmp.dir, 'fallback-keyless'), { enabled: true, fallbackProfile: 'backup' });
    const file = env.OMC_PROVIDER_PROFILES_FILE;
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.backup.accounts = [account('only', { none: true })];
    doc.profiles.backup.baseUrl = LOOPBACK;
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accountPool.fallbackProfile');
  });

  it('accountPool.fallbackOnOutage is false when the field is absent, and true loads with a fallbackProfile', () => {
    const plain = withFallback(join(tmp.dir, 'outage-default'), { enabled: true, fallbackProfile: 'backup' });
    expect(profile.loadProfile(plain).profile.accountPool.fallbackOnOutage).toBe(false);
    const on = withFallback(join(tmp.dir, 'outage-on'), { enabled: true, fallbackProfile: 'backup', fallbackOnOutage: true });
    expect(profile.loadProfile(on).profile.accountPool.fallbackOnOutage).toBe(true);
  });

  it('accountPool.fallbackOnOutage true without a fallbackProfile is a bad_field error with exit 2 that names the field', () => {
    const env = withFallback(join(tmp.dir, 'outage-no-fallback'), { enabled: true, fallbackOnOutage: true });
    const result = codeOf(() => profile.loadProfile(env));
    expect(result).toMatchObject({ code: 'bad_field', exit: 2 });
    expect(result.message).toContain('accountPool.fallbackOnOutage');
  });
});
