/* global process, URL */
// Account command: the listing, the session commands (pin, auto, reset, next) and the terminal-only add and remove.
// Each case runs the command as a process with a profile file, a state directory and, for a session, CLAUDE_CODE_SESSION_ID;
// the settings-copy cases call the entry in this process (inProcess), which needs no gateway: disable never starts one.
// Key files are written by the test and never printed; labels carry a mail-like text to check that it stays out of the model's output.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, runNode } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const CLI = fileURLToPath(new URL('../../../scripts/provider/provider-accounts.cjs', import.meta.url));
const accounts = require(join(LIB, 'accounts.cjs'));
const { loadProfile } = require(join(LIB, 'profile.cjs'));
const settingsLib = require(join(LIB, 'settings.cjs'));
const { main: cliMain } = require(CLI);

const HOUR = 3600_000;
const LABEL_A = 'ana@example.com';

describe.skipIf(process.platform === 'win32')('account command', () => {
  let tmp;
  let counter = 0;

  beforeAll(() => {
    tmp = makeTmp('provider-accounts-cli-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // A profile file with two accounts (alpha, beta) whose key files are written here, the pool switched on, and the
  // environment that finds the profile. Returns the paths the tests need.
  function setup(list) {
    counter += 1;
    const dir = join(tmp.dir, `case-${counter}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keyFile = (id) => {
      const file = join(dir, `key-${id}`);
      writeFileSync(file, `FAKE-KEY-${id.toUpperCase()}\n`, { mode: 0o600 });
      return file;
    };
    const accountList = list ?? [
      { id: 'alpha', label: LABEL_A, type: 'api-key', key: { file: keyFile('alpha') } },
      { id: 'beta', label: 'beta label', type: 'api-key', key: { file: keyFile('beta') } },
    ];
    const file = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: 'https://llm.acme.example/anthropic',
          shimNames: [],
          stateDir: join(dir, 'state'),
          models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
          accounts: accountList,
          accountPool: { enabled: true },
        },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: file };
    const c = {
      dir,
      file,
      env,
      stateFile: join(dir, 'state', 'accounts', 'state.json'),
      journalFile: join(dir, 'state', 'accounts', 'journal.jsonl'),
      keyFile,
      // The token file that `add` expects for an account: keys/<profile>/<id>/token, next to the profiles file.
      tokenFile: (id) => join(dir, 'keys', 'acme', id, 'token'),
      session: (id) => ({ ...env, CLAUDE_CODE_SESSION_ID: id }),
    };
    return c;
  }

  const readState = (c) => JSON.parse(readFileSync(c.stateFile, 'utf8'));
  const journal = (c) => (existsSync(c.journalFile) ? readFileSync(c.journalFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const profileText = (c) => readFileSync(c.file, 'utf8');
  const cli = (args, env) => runNode(CLI, args, { env });
  const out = (run) => `${run.stdout}${run.stderr}`;

  it('lists the accounts without labels, mail addresses, key paths or tokens, in text and in JSON', () => {
    const c = setup();
    const text = cli(['list'], c.env);
    expect(text.status).toBe(0);
    expect(text.stdout).toMatch(/ID\s+TYPE\s+STATE\s+RESET\s+LAST/);
    expect(text.stdout).toMatch(/alpha\s+api-key\s+free/);
    expect(text.stdout).toMatch(/beta\s+api-key\s+free/);
    expect(out(text)).not.toContain('@');
    expect(out(text)).not.toContain(c.dir);
    expect(out(text)).not.toContain('FAKE-KEY');

    const json = cli(['status', '--json'], c.env);
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.accounts.map((a) => a.id)).toEqual(['alpha', 'beta']);
    expect(parsed.accounts[0]).toEqual({ id: 'alpha', type: 'api-key', state: 'free', reset: null, last: null });
    expect(out(json)).not.toContain('@');
    expect(out(json)).not.toContain(c.dir);
  });

  it('prints the label with --labels in a terminal, and refuses --labels from a session', () => {
    const c = setup();
    const terminal = cli(['list', '--labels'], c.env);
    expect(terminal.status).toBe(0);
    expect(terminal.stdout).toContain(LABEL_A);

    const session = cli(['list', '--labels'], c.session('sess-1'));
    expect(session.status).toBe(2);
    expect(out(session)).not.toContain('@');
  });

  it('pin and auto from a session write the session selector and a journal row with source session', () => {
    const c = setup();
    expect(cli(['pin', 'beta'], c.session('sess-1')).status).toBe(0);
    expect(readState(c).sessions['sess-1'].pin).toEqual({ account: 'beta', strict: false });
    expect(journal(c).at(-1)).toMatchObject({ session: 'sess-1', to: 'beta', reason: 'pin', source: 'session' });

    expect(cli(['auto'], c.session('sess-1')).status).toBe(0);
    expect(readState(c).sessions['sess-1'].pin).toBeUndefined();
    expect(journal(c).at(-1)).toMatchObject({ session: 'sess-1', reason: 'unpin', source: 'session' });
  });

  it('needs --session for pin and auto in a terminal, and refuses --session inside a session', () => {
    const c = setup();
    expect(cli(['pin', 'beta'], c.env).status).toBe(2);
    expect(cli(['auto'], c.env).status).toBe(2);
    expect(cli(['pin', 'beta', '--session', 'term-1'], c.env).status).toBe(0);
    expect(readState(c).sessions['term-1'].pin.account).toBe('beta');
    expect(cli(['pin', 'alpha', '--session', 'other'], c.session('sess-1')).status).toBe(2);
    expect(readState(c).sessions.other).toBeUndefined();
  });

  it('next prints the account the selector gets and changes no state', () => {
    const c = setup();
    expect(cli(['pin', 'beta', '--session', 'term-1'], c.env).status).toBe(0);
    const before = statSync(c.stateFile, { bigint: true });
    const picked = cli(['next', '--session', 'term-2'], c.env);
    expect(picked.status).toBe(0);
    expect(picked.stdout.trim()).toBe('alpha');
    const again = cli(['next', '--session', 'term-1'], c.env);
    expect(again.stdout.trim()).toBe('beta');
    const after = statSync(c.stateFile, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(readState(c).sessions['term-2']).toBeUndefined();
  });

  it('pin --strict stores a strict pin; pin --global and auto --global set and clear the global pin, and only a terminal may change it', () => {
    const c = setup();
    expect(cli(['pin', 'beta', '--session', 'term-1', '--strict'], c.env).status).toBe(0);
    expect(readState(c).sessions['term-1'].pin).toEqual({ account: 'beta', strict: true });
    expect(cli(['pin', 'alpha', '--global'], c.env).status).toBe(0);
    expect(readState(c).globalPin).toEqual({ account: 'alpha', strict: false });
    const refused = cli(['pin', 'beta', '--global'], c.session('sess-1'));
    expect(refused.status).toBe(2);
    expect(readState(c).globalPin).toEqual({ account: 'alpha', strict: false });
    const status = JSON.parse(cli(['status', '--json'], c.env).stdout);
    expect(status.globalPin).toEqual({ account: 'alpha', strict: false });
    expect(status.pins).toEqual([{ session: 'term-1', account: 'beta', strict: true }]);
    expect(cli(['auto', '--global'], c.env).status).toBe(0);
    expect(readState(c).globalPin).toBeUndefined();
    expect(cli(['pin', 'beta', '--session', 'term-1', '--global'], c.env).status).toBe(2);
  });

  it('status reads failures.jsonl: the last three failures of each account, newest first, with the account the session was on; a torn row is skipped', () => {
    const c = setup();
    const accounts = join(c.dir, 'state', 'accounts');
    mkdirSync(accounts, { recursive: true, mode: 0o700 });
    const state = { version: 1, sessions: {}, globalPin: null, bench: { accounts: {}, models: {} }, usage: {}, counters: {}, leases: {} };
    state.sessions['f-1'] = { account: 'alpha', lastSeen: 1 };
    state.sessions['f-2'] = { account: 'beta', lastSeen: 1 };
    writeFileSync(c.stateFile, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    const failure = (session, error, at) => JSON.stringify({ t: new Date(at).toISOString(), session_id: session, error, error_details: '' });
    writeFileSync(join(accounts, 'failures.jsonl'), [
      failure('f-1', 'rate_limit', 1000), failure('f-1', 'rate_limit', 2000), failure('f-1', 'overloaded', 3000), failure('f-1', 'rate_limit', 4000),
      failure('f-2', 'billing', 2500), '{ torn',
    ].join('\n') + '\n', { mode: 0o600 });
    const status = JSON.parse(cli(['status', '--json'], c.env).stdout);
    expect(status.failures).toEqual([
      { account: 'alpha', t: new Date(4000).toISOString(), error: 'rate_limit', session: 'f-1' },
      { account: 'alpha', t: new Date(3000).toISOString(), error: 'overloaded', session: 'f-1' },
      { account: 'alpha', t: new Date(2000).toISOString(), error: 'rate_limit', session: 'f-1' },
      { account: 'beta', t: new Date(2500).toISOString(), error: 'billing', session: 'f-2' },
    ]);
    const text = cli(['status'], c.env).stdout;
    expect(text).toMatch(/failures:\n[^\n]*ACCOUNT[^\n]*ERROR/);
    expect(text).toMatch(/alpha\s+\S+\s+overloaded/);
    expect(cli(['list', '--json'], c.env).stdout).not.toContain('failures');
  });

  it('reset clears the bench of an account at once: the listing shows the bench, then the account is free', () => {
    const c = setup();
    const profile = loadProfile(c.env).profile;
    const resetAt = Date.now() + HOUR;
    accounts.markFailure(profile, c.env, { session: 's1', account: 'alpha', reason: 'quota', resetAt });
    const benched = cli(['list'], c.env);
    expect(benched.stdout).toMatch(/alpha\s+api-key\s+benched\s+\S+\s+quota/);
    expect(cli(['next'], c.env).stdout.trim()).toBe('beta');

    expect(cli(['reset', 'alpha'], c.session('sess-1')).status).toBe(0);
    expect(cli(['list'], c.env).stdout).toMatch(/alpha\s+api-key\s+free/);
    expect(cli(['next'], c.env).stdout.trim()).toBe('alpha');
    expect(journal(c).at(-1)).toMatchObject({ to: 'alpha', reason: 'bench_cleared', source: 'session' });
  });

  it('next exits 4 with the nearest reset when every account is benched', () => {
    const c = setup();
    const profile = loadProfile(c.env).profile;
    const resetAt = Date.now() + HOUR;
    accounts.markFailure(profile, c.env, { session: 's1', account: 'alpha', reason: 'quota', resetAt });
    accounts.markFailure(profile, c.env, { session: 's1', account: 'beta', reason: 'quota', resetAt: resetAt + HOUR });
    const run = cli(['next'], c.env);
    expect(run.status).toBe(4);
    expect(run.stdout).toBe(`exhausted until ${new Date(resetAt).toISOString()}\n`);
  });

  it('add and remove refuse a session with exit 2, print one command for a terminal and change nothing', () => {
    const c = setup();
    const before = profileText(c);
    const added = cli(['add', 'gamma', '--type', 'api-key'], c.session('sess-1'));
    expect(added.status).toBe(2);
    expect(out(added)).toContain('provider-accounts.cjs');
    expect(out(added)).not.toContain(c.dir);
    expect(out(added)).not.toContain('@');
    const removed = cli(['remove', 'beta'], c.session('sess-1'));
    expect(removed.status).toBe(2);
    expect(profileText(c)).toBe(before);
  });

  it('add in a terminal prints one command that stores the token without echo, and writes nothing until the token file exists', () => {
    const c = setup();
    const before = profileText(c);
    const run = cli(['add', 'gamma', '--type', 'api-key', '--label', 'gamma label'], c.env);
    expect(run.status).toBe(0);
    const lines = run.stdout.split('\n').filter((line) => line.includes('read -rs'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(c.tokenFile('gamma'));
    expect(lines[0]).toContain('umask 077');
    expect(existsSync(c.tokenFile('gamma'))).toBe(false);
    expect(profileText(c)).toBe(before);
  });

  it('add with the token file in place appends the account; a duplicate id and a profile file with comments are refused', () => {
    const c = setup();
    mkdirSync(join(c.dir, 'keys', 'acme', 'gamma'), { recursive: true, mode: 0o700 });
    writeFileSync(c.tokenFile('gamma'), 'FAKE-KEY-GAMMA\n', { mode: 0o600 });
    const added = cli(['add', 'gamma', '--type', 'api-key', '--label', 'gamma label', '--priority', '3'], c.env);
    expect(added.status).toBe(0);
    const doc = JSON.parse(profileText(c));
    expect(doc.profiles.acme.accounts.at(-1)).toEqual({ id: 'gamma', label: 'gamma label', type: 'api-key', key: { file: c.tokenFile('gamma') }, priority: 3 });
    expect(loadProfile(c.env).profile.accounts.map((a) => a.id)).toEqual(['alpha', 'beta', 'gamma']);

    expect(cli(['add', 'alpha', '--type', 'api-key'], c.env).status).toBe(2);

    const commented = `// keep this comment\n${profileText(c)}`;
    writeFileSync(c.file, commented, { mode: 0o600 });
    const refused = cli(['add', 'delta', '--type', 'api-key'], c.env);
    expect(refused.status).toBe(2);
    expect(out(refused)).toMatch(/comment/i);
    expect(profileText(c)).toBe(commented);
  });

  it('add refuses a token file that others can read', () => {
    const c = setup();
    mkdirSync(join(c.dir, 'keys', 'acme', 'gamma'), { recursive: true, mode: 0o700 });
    writeFileSync(c.tokenFile('gamma'), 'FAKE-KEY-GAMMA\n', { mode: 0o644 });
    chmodSync(c.tokenFile('gamma'), 0o644);
    const before = profileText(c);
    const run = cli(['add', 'gamma', '--type', 'api-key'], c.env);
    expect(run.status).toBe(2);
    expect(out(run)).toMatch(/0600/);
    expect(profileText(c)).toBe(before);
  });

  it('warns when the new account reads a key file that another account already reads', () => {
    const c = setup();
    // beta (set by hand) already reads the token file that add derives for gamma.
    mkdirSync(join(c.dir, 'keys', 'acme', 'gamma'), { recursive: true, mode: 0o700 });
    writeFileSync(c.tokenFile('gamma'), 'FAKE-KEY-GAMMA\n', { mode: 0o600 });
    const doc = JSON.parse(profileText(c));
    doc.profiles.acme.accounts[1].key = { file: c.tokenFile('gamma') };
    writeFileSync(c.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });

    const run = cli(['add', 'gamma', '--type', 'api-key'], c.env);
    expect(run.status).toBe(0);
    expect(out(run)).toMatch(/warning[^\n]*beta/i);
    expect(out(run)).not.toContain(c.dir);
  });

  it('remove deletes the account, leaves its key file, and refuses to remove the last account', () => {
    const c = setup();
    const keyOfBeta = c.keyFile('beta');
    expect(cli(['remove', 'beta'], c.env).status).toBe(0);
    expect(loadProfile(c.env).profile.accounts.map((a) => a.id)).toEqual(['alpha']);
    expect(existsSync(keyOfBeta)).toBe(true);
    expect(statSync(keyOfBeta).mode & 0o777).toBe(0o600);
    expect(cli(['remove', 'alpha'], c.env).status).toBe(2);
    expect(loadProfile(c.env).profile.accounts.map((a) => a.id)).toEqual(['alpha']);
  });

  describe('enable and disable of the settings copy of a running session', () => {
    const TOKEN = 'abcdef0123456789';
    const PORT = 41777;
    const GUARD_SCRIPT = 'provider-bash-guard.cjs';
    const ACCOUNT_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'OMC_ACCOUNT_POOL', 'OMC_ALLOW_LOOPBACK_PROXY_PORT', 'OMC_ACCOUNTS_STATE_DIR', 'OMC_ACCOUNTS_PROFILE', 'OMC_ACCOUNTS_GUARD'];
    const USER_HOOK = { matcher: 'Read', hooks: [{ type: 'command', command: 'node user-hook.cjs' }] };

    // The copy the launcher writes for a session: the user's model, key and hook, with the seven account keys and the guard hook added by addAccountsSession.
    function settingsCopy(c, name = 'work-accounts.json') {
      const dir = join(c.dir, 'state', 'accounts', 'settings');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const { profile } = loadProfile(c.env);
      const copy = settingsLib.addAccountsSession({ model: 'sonnet', env: { KEEP: '1' }, hooks: { PreToolUse: [USER_HOOK] } }, {
        profile,
        baseUrl: `http://127.0.0.1:${PORT}`,
        port: PORT,
        token: TOKEN,
        accountsDir: join(c.dir, 'state', 'accounts'),
        proxyDir: join(c.dir, 'state', 'proxy'),
        guardPath: join(LIB, '..', GUARD_SCRIPT),
      });
      const file = join(dir, name);
      writeFileSync(file, `${JSON.stringify(copy, null, 2)}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
      return file;
    }
    const settingsOf = (file) => JSON.parse(readFileSync(file, 'utf8'));

    // A copy with the user's model and key only, no account keys: what the opening result (enable writes the copy) starts from.
    function userCopy(c) {
      const dir = join(c.dir, 'state', 'accounts', 'settings');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, 'user-accounts.json');
      writeFileSync(file, `${JSON.stringify({ model: 'sonnet', env: { KEEP: '1' } }, null, 2)}\n`, { mode: 0o600 });
      chmodSync(file, 0o600);
      return file;
    }

    // Runs the command in this process with the given variant option; returns the exit status and what it printed.
    function inProcess(argv, env, options) {
    // Runs the command in this process; returns the exit status and what it printed.
    function inProcess(argv, env) {
      const printed = [];
      const capture = (chunk) => {
        printed.push(String(chunk));
        return true;
      };
      const spies = [vi.spyOn(process.stdout, 'write').mockImplementation(capture), vi.spyOn(process.stderr, 'write').mockImplementation(capture)];
      try {
        return { status: cliMain(argv, env), text: printed.join('') };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }

    it('closing result (default): enable writes nothing and prints the command that resumes the session through the launcher', () => {
      const c = setup();
      const file = settingsCopy(c);
      const before = readFileSync(file, 'utf8');
      const run = inProcess(['enable', '--settings', file], c.session('sess-7'));
      expect(run.status).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(run.text).toContain("OMC_PROVIDER_PROFILE='acme'");
      expect(run.text).toContain('provider-accounts-launch.cjs');
      expect(run.text).toContain("--resume 'sess-7'");
    });

    it('closing result: enable of a settings copy that does not exist is a usage error, not a resume command that fails later', () => {
      const c = setup();
      const file = join(c.dir, 'state', 'accounts', 'settings', 'missing-accounts.json');
      expect(inProcess(['enable', '--settings', file], c.session('sess-7')).status).toBe(2);
    });

    it('closing result: a session copy (session-<pid>.json) is resumed without --settings, since the launcher makes a new copy for the resumed session', () => {
      const c = setup();
      const dir = join(c.dir, 'state', 'accounts', 'settings');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, 'session-4711.json');
      writeFileSync(file, `${JSON.stringify({ env: {} })}\n`, { mode: 0o600 });
      const run = inProcess(['enable', '--settings', file], c.session('sess-7'));
      expect(run.status).toBe(0);
      expect(run.text).toContain("--resume 'sess-7'");
      expect(run.text).not.toContain('--settings');
    });

    it('closing result: the resume command names the settings copy, so the resumed session keeps its own settings', () => {
      const c = setup();
      const file = settingsCopy(c);
      const run = inProcess(['enable', '--settings', file], c.session('sess-7'));
      expect(run.status).toBe(0);
      expect(run.text).toContain(`--settings '${file}'`);
    });

    it('disable removes exactly the seven account keys and the guard hook: the user keys and hook stay, the mode stays 0600, no temporary file is left, a second disable changes nothing', () => {
      const c = setup();
      const file = settingsCopy(c);
      expect(Object.keys(settingsOf(file).env).sort()).toEqual(['KEEP', ...ACCOUNT_KEYS].sort());
      expect(settingsOf(file).hooks.PreToolUse).toHaveLength(2);
      const run = inProcess(['disable', '--settings', file], c.session('sess-7'));
      expect(run.status).toBe(0);
      expect(run.text).not.toMatch(/^disabled$/m);
      expect(run.text).toMatch(/may keep the gateway until it ends/);
      expect(settingsOf(file)).toEqual({ model: 'sonnet', env: { KEEP: '1' }, hooks: { PreToolUse: [USER_HOOK] } });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(dirname(file)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      const after = readFileSync(file, 'utf8');
      expect(inProcess(['disable', '--settings', file], c.session('sess-7')).status).toBe(0);
      expect(readFileSync(file, 'utf8')).toBe(after);
    });

    it('a terminal names the session with --session; a missing session or settings file is a usage error', () => {
      const c = setup();
      const file = settingsCopy(c);
      const before = readFileSync(file, 'utf8');
      const named = inProcess(['enable', '--settings', file, '--session', 'sess-8'], c.env);
      expect(named.status).toBe(0);
      expect(named.text).toContain("--resume 'sess-8'");
      expect(inProcess(['enable', '--settings', file], c.env).status).toBe(2);
      expect(inProcess(['enable'], c.session('sess-7')).status).toBe(2);
      expect(inProcess(['disable'], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe(before);
    });

    it('enable and disable refuse a file outside the accounts settings directory: exit 2, the file is byte-identical', () => {
      const c = setup();
      const outside = join(c.dir, 'user-settings.json');
      writeFileSync(outside, `${JSON.stringify({ model: 'sonnet', env: { KEEP: '1' }, hooks: { PreToolUse: [USER_HOOK] } })}\n`, { mode: 0o600 });
      const before = readFileSync(outside, 'utf8');
      expect(inProcess(['enable', '--settings', outside], c.session('sess-7')).status).toBe(2);
      expect(inProcess(['disable', '--settings', outside], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(outside, 'utf8')).toBe(before);
    });

    it('a ".." spelling that returns to the accounts settings directory names the same copy: it is disabled (the .. is written by hand, path.join would drop it)', () => {
      const c = setup();
      const file = settingsCopy(c);
      const spelled = `${dirname(file)}/../settings/${basename(file)}`;
      expect(spelled).toContain('/../');
      expect(inProcess(['disable', '--settings', spelled], c.session('sess-7')).status).toBe(0);
      expect(settingsOf(file).env).toEqual({ KEEP: '1' });
    });

    it('a ".." spelling that leaves the accounts settings directory is refused: exit 2, the copy is byte-identical', () => {
      const c = setup();
      const file = settingsCopy(c);
      const before = readFileSync(file, 'utf8');
      const spelled = `${dirname(file)}/../x/${basename(file)}`;
      expect(inProcess(['disable', '--settings', spelled], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe(before);
    });

    it('a symlink to the accounts settings directory names the same copy: it is disabled', () => {
      const c = setup();
      const file = settingsCopy(c);
      const link = join(c.dir, 'settings-link');
      symlinkSync(dirname(file), link);
      expect(inProcess(['disable', '--settings', join(link, basename(file))], c.session('sess-7')).status).toBe(0);
      expect(settingsOf(file).env).toEqual({ KEEP: '1' });
    });

    it('a symlink directory that points outside the accounts settings directory is refused: exit 2, the target is left as it was', () => {
      const c = setup();
      const outsideDir = join(c.dir, 'elsewhere');
      mkdirSync(outsideDir, { recursive: true });
      const target = join(outsideDir, 'work-accounts.json');
      writeFileSync(target, `${JSON.stringify({ model: 'sonnet', env: { KEEP: '1' } })}\n`, { mode: 0o600 });
      const before = readFileSync(target, 'utf8');
      mkdirSync(join(c.dir, 'state', 'accounts'), { recursive: true });
      symlinkSync(outsideDir, join(c.dir, 'state', 'accounts', 'settings-out'));
      expect(inProcess(['disable', '--settings', join(c.dir, 'state', 'accounts', 'settings-out', 'work-accounts.json')], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(target, 'utf8')).toBe(before);
    });

    it('disable refuses a copy that is not plain JSON or not a JSON object: exit 2, the file is left as it was', () => {
      const c = setup();
      const dir = join(c.dir, 'state', 'accounts', 'settings');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const broken = join(dir, 'broken-accounts.json');
      const array = join(dir, 'array-accounts.json');
      writeFileSync(broken, '{ not json', { mode: 0o600 });
      writeFileSync(array, '[1,2]', { mode: 0o600 });
      expect(inProcess(['disable', '--settings', broken], c.session('sess-7')).status).toBe(2);
      expect(inProcess(['disable', '--settings', array], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(broken, 'utf8')).toBe('{ not json');
      expect(readFileSync(array, 'utf8')).toBe('[1,2]');
    });

    it('closing result (default): disable removes the keys and the guard hook, and does not claim that the running session changed', async () => {
      const c = setup();
      const file = userCopy(c);
      const gw = await gateway(c);
      try {
        expect(inProcess(['enable', '--settings', file], c.session('sess-7'), { enableInRunningSession: true }).status).toBe(0);
        const run = inProcess(['disable', '--settings', file], c.session('sess-7'));
        expect(run.status).toBe(0);
        expect(run.text).not.toMatch(/^disabled$/m);
        expect(run.text).toMatch(/may keep the gateway until it ends/);
        expect(settingsOf(file)).toEqual({ model: 'sonnet', env: { KEEP: '1' } });
      } finally {
        await gw.stop();
      }
    });

    it('opening result: enable adds the seven account keys to the copy, keeps the user keys and never prints the token', async () => {
      const c = setup();
      const file = userCopy(c);
      const gw = await gateway(c);
      try {
        const run = inProcess(['enable', '--settings', file], c.session('sess-7'), { enableInRunningSession: true });
        expect(run.status).toBe(0);
        expect(run.text).not.toContain(TOKEN);
        expect(settingsOf(file)).toEqual({
          model: 'sonnet',
          env: {
            KEEP: '1',
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}`,
            ANTHROPIC_CUSTOM_HEADERS: `x-omc-accounts-token: ${TOKEN}`,
            OMC_ACCOUNT_POOL: 'anthropic',
            OMC_ALLOW_LOOPBACK_PROXY_PORT: String(PORT),
            OMC_ACCOUNTS_STATE_DIR: join(c.dir, 'state', 'accounts'),
            OMC_ACCOUNTS_PROFILE: 'acme',
            OMC_ACCOUNTS_GUARD: expect.any(String),
          },
          hooks: { PreToolUse: [expect.objectContaining({ hooks: [expect.objectContaining({ type: 'command' })] })] },
        });
        expect(statSync(file).mode & 0o777).toBe(0o600);
      } finally {
        await gw.stop();
      }
    });

    it('opening result: disable removes exactly the seven keys; a second disable changes nothing', async () => {
      const c = setup();
      const file = userCopy(c);
      const gw = await gateway(c);
      try {
        expect(inProcess(['enable', '--settings', file], c.env, { enableInRunningSession: true }).status).toBe(0);
        expect(inProcess(['disable', '--settings', file], c.env, { enableInRunningSession: true }).status).toBe(0);
        expect(settingsOf(file)).toEqual({ model: 'sonnet', env: { KEEP: '1' } });
        const after = readFileSync(file, 'utf8');
        expect(inProcess(['disable', '--settings', file], c.env, { enableInRunningSession: true }).status).toBe(0);
        expect(readFileSync(file, 'utf8')).toBe(after);
      } finally {
        await gw.stop();
      }
    });

    it('a terminal names the session with --session; a missing session or settings file is a usage error', () => {
      const c = setup();
      const file = settingsCopy(c);
      const before = readFileSync(file, 'utf8');
      const named = inProcess(['enable', '--settings', file, '--session', 'sess-8'], c.env);
      expect(named.status).toBe(0);
      expect(named.text).toContain("--resume 'sess-8'");
      expect(inProcess(['enable', '--settings', file], c.env).status).toBe(2);
      expect(inProcess(['enable'], c.session('sess-7')).status).toBe(2);
      expect(inProcess(['disable'], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe(before);
    });

    it('enable and disable refuse a file outside the accounts settings directory: exit 2, the file is byte-identical', () => {
      const c = setup();
      const outside = join(c.dir, 'user-settings.json');
      writeFileSync(outside, `${JSON.stringify({ model: 'sonnet', env: { KEEP: '1' }, hooks: { PreToolUse: [USER_HOOK] } })}\n`, { mode: 0o600 });
      const before = readFileSync(outside, 'utf8');
      expect(inProcess(['enable', '--settings', outside], c.session('sess-7')).status).toBe(2);
      expect(inProcess(['disable', '--settings', outside], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(outside, 'utf8')).toBe(before);
    });

    it('a ".." spelling that returns to the accounts settings directory names the same copy: it is disabled (the .. is written by hand, path.join would drop it)', () => {
      const c = setup();
      const file = settingsCopy(c);
      const spelled = `${dirname(file)}/../settings/${basename(file)}`;
      expect(spelled).toContain('/../');
      expect(inProcess(['disable', '--settings', spelled], c.session('sess-7')).status).toBe(0);
      expect(settingsOf(file).env).toEqual({ KEEP: '1' });
    });

    it('a ".." spelling that leaves the accounts settings directory is refused: exit 2, the copy is byte-identical', () => {
      const c = setup();
      const file = userCopy(c);
      const before = readFileSync(file, 'utf8');
      const spelled = `${dirname(file)}/../x/${basename(file)}`;
      expect(inProcess(['disable', '--settings', spelled], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(file, 'utf8')).toBe(before);
    });

    it('a symlink to the accounts settings directory names the same copy: it is disabled', () => {
      const c = setup();
      const file = settingsCopy(c);
      const link = join(c.dir, 'settings-link');
      symlinkSync(dirname(file), link);
      expect(inProcess(['disable', '--settings', join(link, basename(file))], c.session('sess-7')).status).toBe(0);
      expect(settingsOf(file).env).toEqual({ KEEP: '1' });
    });

    it('a symlink directory that points outside the accounts settings directory is refused: exit 2, the target is left as it was', () => {
      const c = setup();
      const outsideDir = join(c.dir, 'elsewhere');
      mkdirSync(outsideDir, { recursive: true });
      const target = join(outsideDir, 'work-accounts.json');
      writeFileSync(target, `${JSON.stringify({ model: 'sonnet', env: { KEEP: '1' } })}\n`, { mode: 0o600 });
      const before = readFileSync(target, 'utf8');
      mkdirSync(join(c.dir, 'state', 'accounts'), { recursive: true });
      symlinkSync(outsideDir, join(c.dir, 'state', 'accounts', 'settings-out'));
      expect(inProcess(['disable', '--settings', join(c.dir, 'state', 'accounts', 'settings-out', 'work-accounts.json')], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(target, 'utf8')).toBe(before);
    });

    it('disable refuses a copy that is not plain JSON or not a JSON object: exit 2, the file is left as it was', () => {
      const c = setup();
      const dir = join(c.dir, 'state', 'accounts', 'settings');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const broken = join(dir, 'broken-accounts.json');
      const array = join(dir, 'array-accounts.json');
      writeFileSync(broken, '{ not json', { mode: 0o600 });
      writeFileSync(array, '[1,2]', { mode: 0o600 });
      expect(inProcess(['disable', '--settings', broken], c.session('sess-7')).status).toBe(2);
      expect(inProcess(['disable', '--settings', array], c.session('sess-7')).status).toBe(2);
      expect(readFileSync(broken, 'utf8')).toBe('{ not json');
      expect(readFileSync(array, 'utf8')).toBe('[1,2]');
    });

    it('the account keys are the seven keys the launcher writes into a session settings copy', () => {
      const c = setup();
      const { profile } = loadProfile(c.env);
      const written = settingsLib.addAccountsSession({}, { profile, baseUrl: `http://127.0.0.1:${PORT}`, port: PORT, token: TOKEN, accountsDir: join(c.dir, 'state', 'accounts'), proxyDir: join(c.dir, 'state', 'proxy'), guardPath: join(LIB, '..', GUARD_SCRIPT) });
      expect(Object.keys(written.env).sort()).toEqual([...ACCOUNT_KEYS].sort());
    });
  });

});
