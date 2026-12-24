/* global process */
// Claude workers of a profile with the account pool (accountPool.enabled): one lease per worker on the account with the fewest
// leases, the gateway keys of the lead passed on, the process transport (the leased account's token in the child environment
// only, the scrub switch, the lead's config directory for hooks), the refusals and the release at the end. The fake `claude`
// makes no network connection; keys are fixtures.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, fakeKeyFile, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const WORKER_SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-worker.cjs', import.meta.url));
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const CONFIG_DIR_MODULE = fileURLToPath(new URL('../../../scripts/lib/config-dir.mjs', import.meta.url));
const accounts = require(join(LIB, 'accounts.cjs'));
const { loadProfile } = require(join(LIB, 'profile.cjs'));

const GATEWAY_PORT = 41007;
// The seven keys the account session of the lead carries (addAccountsSession); the worker gets them from the lead's environment.
const LEAD_GATEWAY = {
  OMC_ACCOUNT_POOL: 'anthropic',
  OMC_ALLOW_LOOPBACK_PROXY_PORT: String(GATEWAY_PORT),
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`,
  ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123',
  OMC_ACCOUNTS_STATE_DIR: '',
  OMC_ACCOUNTS_PROFILE: 'acme',
  OMC_ACCOUNTS_GUARD: '{}',
};
const SECRET_NAMES = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS'];
const SEEN_NAMES = ['CLAUDE_CODE_SUBPROCESS_ENV_SCRUB', 'OMC_CLAUDE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'OMC_PROVIDER', 'OMC_ACCOUNT_POOL', 'OMC_ALLOW_LOOPBACK_PROXY_PORT'];

// Fake real `claude`: records argv, the names of interest and the secret values (fake.secrets.json, the only file that may hold a token),
// then runs a hook-like read of the config directory after the scrub has dropped CLAUDE_CONFIG_DIR, as the real scrub does.
const FAKE_CLAUDE = [
  `#!${process.execPath}`,
  "const fs = require('node:fs');",
  'const home = process.env.HOME;',
  "const i = process.argv.lastIndexOf('--settings'); if (i >= 0) { const v = process.argv[i + 1]; if (v.trimStart().startsWith('{')) fs.writeFileSync(home + '/fake.settings.json', v); else fs.copyFileSync(v, home + '/fake.settings.json'); }",
  'const seen = { argv: process.argv.slice(2), path: process.env.PATH || \'\', env: {}, hookConfigDir: null };',
  `for (const n of ${JSON.stringify(SEEN_NAMES)}) seen.env[n] = process.env[n] ?? null;`,
  `const secrets = {}; for (const n of ${JSON.stringify(SECRET_NAMES)}) secrets[n] = process.env[n] ?? null;`,
  "fs.writeFileSync(home + '/fake.secrets.json', JSON.stringify(secrets));",
  'delete process.env.CLAUDE_CONFIG_DIR;',
  `(async () => { const { getClaudeConfigDir } = await import(${JSON.stringify(CONFIG_DIR_MODULE)}); seen.hookConfigDir = getClaudeConfigDir(); fs.writeFileSync(home + '/fake.seen.json', JSON.stringify(seen)); })();`,
  '',
].join('\n');

const account = (id, key, extra = {}) => ({ id, label: `label of ${id}`, type: 'api-key', key, ...extra });

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

describe.skipIf(process.platform === 'win32')('provider worker of a Claude role with the account pool', () => {
  let tmp;
  let fake;
  let counter = 0;
  beforeAll(() => {
    tmp = makeTmp('provider-worker-accounts-');
    fake = join(tmp.dir, 'fake-claude');
    writeFileSync(fake, FAKE_CLAUDE, { mode: 0o755 });
    chmodSync(fake, 0o755);
  });
  afterAll(() => tmp.cleanup());

  // A fresh profile with the given accounts; keys live outside the directory the tests scan for leaks.
  const fixture = (accountList, accountPool = { enabled: true }) => {
    const n = ++counter;
    const dir = join(tmp.dir, `f${n}`);
    const { env } = writeProfile(join(dir, 'cfg'), { apiKey: undefined, accounts: accountList, accountPool }, { tuned: false });
    mkdirSync(join(dir, 'work'), { recursive: true });
    const home = env.HOME;
    mkdirSync(home, { recursive: true });
    const state = join(dir, 'cfg', 'state', 'accounts');
    const profile = loadProfile(env).profile;
    const seen = () => JSON.parse(readFileSync(join(home, 'fake.seen.json'), 'utf8'));
    const secrets = () => JSON.parse(readFileSync(join(home, 'fake.secrets.json'), 'utf8'));
    const journal = () => (existsSync(join(state, 'journal.jsonl')) ? readFileSync(join(state, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
    const leasesOnDisk = () => JSON.parse(readFileSync(join(state, 'state.json'), 'utf8')).leases;
    const workers = () => (existsSync(join(dir, 'cfg', 'state', 'workers.jsonl')) ? readFileSync(join(dir, 'cfg', 'state', 'workers.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
    const run = (extraEnv = {}, args = ['--model', 'opus']) => {
      for (const name of ['fake.seen.json', 'fake.secrets.json', 'fake.settings.json']) rmSync(join(home, name), { force: true });
      const result = spawnSync(process.execPath, [WORKER_SCRIPT, ...args], {
        encoding: 'utf8',
        cwd: join(dir, 'work'),
        env: {
          ...env,
          OMC_PROVIDER_CLAUDE_BIN: fake,
          OMC_TEAM_WORKER: 'team-a/critic-1',
          OMC_TEAM_NAME: 'team-a',
          OMC_TEAM_ROLE: 'critic',
          ...extraEnv,
        },
      });
      const called = existsSync(join(home, 'fake.seen.json'));
      return { ...result, called };
    };
    return { dir, home, env, profile, state, seen, secrets, journal, leasesOnDisk, workers, run };
  };
  const keyFile = (value) => fakeKeyFile(join(tmp.dir, `keys-${++counter}`), value);

  it('the guard hook of the worker copy refuses cat of its key file and env, lets echo through, and the copy is removed when the child has ended', () => {
    const key = keyFile('FAKE-KEY-HOOK-0123456789');
    const f = fixture([account('a', { file: key })]);
    const lead = { ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123' };
    const r = f.run(lead, ['--model', 'opus']);
    expect(r.status, r.stderr).toBe(0);
    const seen = f.seen();
    expect(existsSync(seen.argv[seen.argv.indexOf('--settings') + 1]), 'the settings copy is removed after the last child').toBe(false);
    // The copy the child received (the fake claude keeps it in its home directory); its hook runs here as the child runs it.
    const copy = JSON.parse(readFileSync(join(f.home, 'fake.settings.json'), 'utf8'));
    const hook = copy.hooks.PreToolUse.find((entry) => entry.hooks[0].command.includes('provider-bash-guard')).hooks[0].command;
    const hookAnswer = (command) => spawnSync(hook, { shell: true, encoding: 'utf8', input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), env: { PATH: process.env.PATH, HOME: f.home } });
    for (const command of [`cat ${key}`, 'env']) expect(hookAnswer(command).stdout, command).toContain('"permissionDecision":"deny"');
    const allowed = hookAnswer('echo ok');
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).not.toContain('"permissionDecision":"deny"');
  });

  it('keeps the own --settings of the caller in the account guard copy and passes one --settings', () => {
    const f = fixture([account('a', { file: keyFile('FAKE-KEY-A-0123456789') })]);
    const lead = { ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123' };
    const own = { permissions: { deny: ['Bash(rm -rf /)'] } };
    const r = f.run(lead, ['--model', 'opus', '--settings', JSON.stringify(own)]);
    expect(r.status, r.stderr).toBe(0);
    const seen = f.seen();
    expect(seen.argv.filter((arg) => arg === '--settings')).toHaveLength(1);
    const copy = JSON.parse(readFileSync(join(f.home, 'fake.settings.json'), 'utf8'));
    expect(copy.permissions).toEqual(own.permissions);
    expect(copy.hooks.PreToolUse).toHaveLength(1);
    expect(copy.hooks.PreToolUse[0].hooks[0].command).toContain('OMC_ACCOUNT_POOL=anthropic');
  });

  it('takes the lease of the account with the fewest leases, passes the lead gateway keys, gives no provider restrictions, and releases the lease at the end', () => {
    const f = fixture([account('a', { file: keyFile('FAKE-KEY-A-0123456789') }), account('b', { file: keyFile('FAKE-KEY-B-0123456789') })]);
    // Another worker holds account a.
    accounts.lease(f.profile, f.env, { owner: 'other-worker', pid: process.pid });
    const lead = { ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123' };
    const r = f.run(lead);
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    const seen = f.seen();
    // No provider role: no provider settings, no provider marker, no shim directory in PATH.
    // The one --settings is the copy of the account guard: its hook carries the account marker and the accounts directory, and no address or token.
    expect(seen.argv.filter((arg) => arg === '--settings')).toHaveLength(1);
    const guardCopy = readFileSync(join(f.home, 'fake.settings.json'), 'utf8');
    const copy = JSON.parse(guardCopy);
    expect(copy.env).toBeUndefined();
    expect(copy.apiKeyHelper).toBeUndefined();
    expect(copy.hooks.PreToolUse).toHaveLength(1);
    expect(copy.hooks.PreToolUse[0].hooks[0].command).toContain('OMC_ACCOUNT_POOL=anthropic');
    expect(copy.hooks.PreToolUse[0].hooks[0].command).toContain('OMC_ACCOUNTS_STATE_DIR=');
    expect(guardCopy).not.toContain(lead.ANTHROPIC_BASE_URL);
    expect(guardCopy).not.toContain('client-token-0123');
    expect(seen.env.OMC_PROVIDER).toBeNull();
    expect(seen.path.startsWith(join(f.dir, 'cfg', 'state', 'shims-worker'))).toBe(false);
    // The gateway keys of the lead arrive unchanged; the child holds no account token and the scrub switch is on.
    expect(seen.env.ANTHROPIC_BASE_URL).toBe(lead.ANTHROPIC_BASE_URL);
    expect(f.secrets().CLAUDE_CODE_OAUTH_TOKEN).toBeNull();
    expect(f.secrets().ANTHROPIC_CUSTOM_HEADERS).toBe(lead.ANTHROPIC_CUSTOM_HEADERS);
    expect(seen.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe('1');
    expect(seen.env.OMC_CLAUDE_CONFIG_DIR).toBe(join(f.home, '.claude'));
    expect(seen.hookConfigDir).toBe(join(f.home, '.claude'));
    // The worker took account b (fewest leases), and its lease is gone when the child has ended.
    const rows = f.journal();
    expect(rows.some((row) => row.reason === 'lease' && row.to === 'b')).toBe(true);
    expect(rows.some((row) => row.reason === 'release' && row.from === 'b')).toBe(true);
    expect(Object.keys(f.leasesOnDisk())).toEqual(['other-worker']);
  });

  it('gateway transport without CLAUDE_CONFIG_DIR or OMC_CLAUDE_CONFIG_DIR: the child gets no CLAUDE_CONFIG_DIR, so Claude Code reads ~/.claude.json', () => {
    const f = fixture([account('a', { file: keyFile('FAKE-KEY-A-0123456789') })]);
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state, CLAUDE_CONFIG_DIR: undefined, OMC_CLAUDE_CONFIG_DIR: undefined });
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    const seen = f.seen();
    expect(seen.env.CLAUDE_CONFIG_DIR).toBeNull();
    expect(seen.env.OMC_CLAUDE_CONFIG_DIR).toBe(join(f.home, '.claude'));
    expect(seen.hookConfigDir).toBe(join(f.home, '.claude'));
  });

  it('process transport: the leased account token reaches the child environment only, with the scrub switch and the lead config directory', () => {
    const token = 'oauth-fixture-TOKEN-0123456789';
    const f = fixture([account('sub', { file: keyFile(token) }, { type: 'oauth-token' })], { enabled: true, transport: 'process' });
    const leadConfig = join(f.dir, 'lead-config');
    const r = f.run({ CLAUDE_CONFIG_DIR: leadConfig });
    expect(r.status, r.stderr).toBe(0);
    const seen = f.seen();
    expect(f.secrets().CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    expect(seen.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe('1');
    expect(seen.env.OMC_CLAUDE_CONFIG_DIR).toBe(leadConfig);
    expect(seen.hookConfigDir).toBe(leadConfig);
    // The token is in no file the worker writes: not in argv, the settings, the state, the journal or the log.
    expect(JSON.stringify(seen.argv)).not.toContain(token);
    for (const file of listFiles(f.dir).filter((path) => !path.endsWith('fake.secrets.json'))) {
      expect(readFileSync(file, 'utf8'), file).not.toContain(token);
    }
  });

  it.each([
    ['ANTHROPIC_API_KEY', { ANTHROPIC_API_KEY: 'sk-fixture-0123456789' }],
    ['ANTHROPIC_AUTH_TOKEN', { ANTHROPIC_AUTH_TOKEN: 'auth-fixture-0123456789' }],
  ])('process transport refuses an %s in the environment with exit 2 and starts no claude', (name, extra) => {
    const f = fixture([account('sub', { file: keyFile('oauth-fixture-TOKEN-0123456789') }, { type: 'oauth-token' })], { enabled: true, transport: 'process' });
    const r = f.run(extra);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(name);
    expect(r.called).toBe(false);
  });

  it('process transport refuses an apiKeyHelper in the worker settings with exit 2 and starts no claude', () => {
    const f = fixture([account('sub', { file: keyFile('oauth-fixture-TOKEN-0123456789') }, { type: 'oauth-token' })], { enabled: true, transport: 'process' });
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }));
    const r = f.run();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('apiKeyHelper');
    expect(r.called).toBe(false);
  });

  it('process transport: the gateway keys of the lead environment stay out of the child, which gets the leased token only', () => {
    const token = 'oauth-fixture-TOKEN-0123456789';
    const f = fixture([account('sub', { file: keyFile(token) }, { type: 'oauth-token' })], { enabled: true, transport: 'process' });
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state });
    expect(r.status, r.stderr).toBe(0);
    const seen = f.seen();
    expect(seen.env.ANTHROPIC_BASE_URL).toBeNull();
    expect(seen.env.OMC_ACCOUNT_POOL).toBeNull();
    expect(seen.env.OMC_ALLOW_LOOPBACK_PROXY_PORT).toBeNull();
    expect(f.secrets().ANTHROPIC_CUSTOM_HEADERS).toBeNull();
    expect(f.secrets().CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
  });

  it.each([
    ['the user settings.local.json', (f) => join(f.home, '.claude', 'settings.local.json'), { apiKeyHelper: '/bin/true' }, 'apiKeyHelper'],
    ['the user settings.json env block', (f) => join(f.home, '.claude', 'settings.json'), { env: { ANTHROPIC_BASE_URL: 'https://llm.acme.example/anthropic' } }, 'env.ANTHROPIC_BASE_URL'],
    ['the project settings.json env block', (f) => join(f.dir, 'work', '.claude', 'settings.json'), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-fixture-x' } }, 'env.CLAUDE_CODE_OAUTH_TOKEN'],
    ['the project settings.local.json', (f) => join(f.dir, 'work', '.claude', 'settings.local.json'), { apiKeyHelper: '/bin/true' }, 'apiKeyHelper'],
  ])('process transport refuses %s with exit 2 and starts no claude; the message names the file and the field only', (_, locate, content, field) => {
    const f = fixture([account('sub', { file: keyFile('oauth-fixture-TOKEN-0123456789') }, { type: 'oauth-token' })], { enabled: true, transport: 'process' });
    const target = locate(f);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, JSON.stringify(content));
    const r = f.run();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(field);
    expect(r.stderr).not.toContain('llm.acme.example');
    expect(r.called).toBe(false);
  });

  it.each([
    ['a --settings JSON that sets a foreign base URL', () => ['--settings', JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://llm.acme.example/anthropic' } })], 'the --settings JSON sets env.ANTHROPIC_BASE_URL'],
    ['a --settings JSON that is not valid JSON', () => ['--settings', '{"env": {'], 'the --settings JSON is not valid JSON'],
    ['a --settings file that does not exist', (f) => ['--settings', join(f.dir, 'missing-settings.json')], 'does not exist to check'],
  ])('process transport refuses %s with exit 2 and starts no claude; the message names the source and the field only', (_, settingsArgs, message) => {
    const f = fixture([account('sub', { file: keyFile('oauth-fixture-TOKEN-0123456789') }, { type: 'oauth-token' })], { enabled: true, transport: 'process' });
    const r = f.run({}, ['--model', 'opus', ...settingsArgs(f)]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(message);
    expect(r.stderr).not.toContain('llm.acme.example');
    expect(r.called).toBe(false);
  });

  it('process transport refuses an ANTHROPIC_BASE_URL outside Anthropic in the project settings of the worker directory: exit 2, no claude, the token is not printed', () => {
    const token = 'oauth-fixture-TOKEN-0123456789';
    const f = fixture([account('sub', { file: keyFile(token) }, { type: 'oauth-token' })], { enabled: true, transport: 'process' });
    mkdirSync(join(f.dir, 'work', '.claude'), { recursive: true });
    writeFileSync(join(f.dir, 'work', '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://llm.acme.example/anthropic' } }));
    const r = f.run();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('env.ANTHROPIC_BASE_URL');
    expect(r.called).toBe(false);
    expect(existsSync(join(f.home, 'fake.secrets.json'))).toBe(false);
    expect(r.stdout + r.stderr).not.toContain(token);
  });

  it('gateway transport refuses a subscription account when the lead is not on the account gateway, with exit 3 and no claude', () => {
    const f = fixture([account('sub', { file: keyFile('oauth-fixture-TOKEN-0123456789') }, { type: 'oauth-token' })]);
    const r = f.run();
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/gateway/);
    expect(r.called).toBe(false);
  });

  it('refuses the start with exit 3 when every account is benched (no lease), and names the account pool', () => {
    const f = fixture([account('a', { file: keyFile('FAKE-KEY-A-0123456789') }), account('b', { file: keyFile('FAKE-KEY-B-0123456789') })]);
    const until = Date.now() + 3600_000;
    mkdirSync(f.state, { recursive: true });
    writeFileSync(join(f.state, 'state.json'), `${JSON.stringify({ version: 1, sessions: {}, bench: { accounts: { a: { until }, b: { until } }, models: {} }, usage: {}, counters: {}, leases: {} })}\n`);
    const r = f.run({ ...LEAD_GATEWAY, OMC_ACCOUNTS_STATE_DIR: f.state });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/account pool/);
    expect(r.called).toBe(false);
    expect(f.workers().at(-1)?.result).toBe('aborted-no-account');
  });
});
