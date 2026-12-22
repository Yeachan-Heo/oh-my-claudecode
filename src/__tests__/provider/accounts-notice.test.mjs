/* global process, setTimeout */
// Account pool notices (scripts/accounts-notice.mjs) and the reading of the pool journal (scripts/lib/accounts-view.mjs). The hook runs as
// hooks/hooks.json runs it: a node process with the event on stdin. The gateway restart uses the real provider-proxy.mjs (a detached server
// on the fixed port, stopped at the end of its case); no upstream is contacted.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, stubProxyProcess } from './_helpers.mjs';
import * as view from '../../../scripts/lib/accounts-view.mjs';

const require = createRequire(import.meta.url);
const HOOK = fileURLToPath(new URL('../../../scripts/accounts-notice.mjs', import.meta.url));
const PROXY = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const { readClient } = require('../../../scripts/provider/lib/proxy-state.cjs');
const { loadProfile, statePath } = require('../../../scripts/provider/lib/profile.cjs');
const TOKEN = 'client-token-0123456789';
const KEY = 'FAKE-KEY-GATEWAY-0001';
// A pid no process has: the gateway is down.
const DEAD_PID = 2147483646;
// A day ago, so the rows of the fixtures stay inside the sweep window of the notice hook (a cursor older than CURSOR_MAX_AGE_MS is swept).
const T0 = Date.now() - 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const json = JSON.stringify;

// One journal row in the shape scripts/provider/lib/accounts.cjs writes.
const row = (at, fields) => `${json({ t: iso(at), session: null, from: null, to: null, model: null, reason: null, reset: null, source: 'test', ...fields })}\n`;
const benchRow = (at, account, reason, reset) => row(at, { from: account, reason, reset, source: 'refuse' });
const moveRow = (at, session, from, to, reason) => row(at, { session, from, to, reason, source: 'select' });
const message = (out) => JSON.parse(out).systemMessage;

describe.skipIf(process.platform === 'win32')('account notices', () => {
  let tmp;
  let counter = 0;
  beforeAll(() => {
    tmp = makeTmp('accounts-notice-');
  });
  afterAll(() => tmp.cleanup());

  // A fresh case: a home directory, a state directory with the pool files, and the environment of an account session.
  function fixture() {
    counter += 1;
    const dir = join(tmp.dir, `c${counter}`);
    const home = join(dir, 'home');
    const accounts = join(dir, 'state', 'accounts');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(accounts, { recursive: true, mode: 0o700 });
    const env = { PATH: process.env.PATH, HOME: home, OMC_ACCOUNTS_STATE_DIR: accounts };
    const journal = (text) => writeFileSync(join(accounts, 'journal.jsonl'), text, { mode: 0o600 });
    const append = (text) => writeFileSync(join(accounts, 'journal.jsonl'), text, { mode: 0o600, flag: 'a' });
    const state = (value) => writeFileSync(join(accounts, 'state.json'), `${json(value)}\n`, { mode: 0o600 });
    const run = (payload, extra = {}) => {
      const merged = { ...env, ...extra };
      for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
      const r = spawnSync(process.execPath, [HOOK], { input: json(payload), env: merged, encoding: 'utf8', timeout: 45000 });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };
    return { dir, home, accounts, env, journal, append, state, run };
  }

  describe('outside an account session', () => {
    it('Stop and UserPromptSubmit end with no output and write no cursor when OMC_ACCOUNTS_STATE_DIR is unset', () => {
      const f = fixture();
      f.journal(moveRow(T0, 's1', 'a', 'b', 'benched'));
      for (const hook_event_name of ['Stop', 'UserPromptSubmit']) {
        const r = f.run({ hook_event_name, session_id: 's1' }, { OMC_ACCOUNTS_STATE_DIR: undefined, OMC_ACCOUNT_POOL: undefined });
        expect(r.status).toBe(0);
        expect(r.out).toBe('');
      }
      expect(existsSync(join(f.accounts, 'cursors'))).toBe(false);
    });

    it('ends with no output and writes nothing when OMC_ACCOUNTS_STATE_DIR is unset', () => {
      const f = fixture();
      const r = f.run({ hook_event_name: 'StopFailure', session_id: 's1', error: 'rate_limit' }, { OMC_ACCOUNTS_STATE_DIR: undefined });
      expect(r.status).toBe(0);
      expect(r.out).toBe('');
      expect(existsSync(join(f.accounts, 'failures.jsonl'))).toBe(false);
    });
  });

  describe('Stop and UserPromptSubmit', () => {
    it('shows each change of the session once, with the bench reason and its reset time, and ids only', () => {
      const f = fixture();
      const reset = T0 + 3600_000;
      f.state({ version: 1, sessions: { s1: { account: 'b', lastSeen: T0 } }, bench: { accounts: {}, models: {} }, usage: {}, counters: {}, leases: {} });
      f.journal(
        moveRow(T0, 's1', null, 'a', 'first') +
        benchRow(T0 + 300_000, 'a', 'retry_after', reset) +
        moveRow(T0 + 300_001, 's1', 'a', 'b', 'benched') +
        moveRow(T0 + 400_000, 's2', 'a', 'b', 'benched'),
      );
      const first = f.run({ hook_event_name: 'Stop', session_id: 's1' });
      expect(first.status).toBe(0);
      expect(message(first.out)).toBe(`account changed from a to b, reason: limit, reset: ${view.formatTime(reset)}`);
      expect(f.run({ hook_event_name: 'Stop', session_id: 's1' }).out).toBe('');
      f.append(moveRow(T0 + 7200_000, 's1', 'b', 'a', 'pinned'));
      expect(message(f.run({ hook_event_name: 'Stop', session_id: 's1' }).out)).toBe('account changed from b to a (back to the pinned account)');
      expect(f.run({ hook_event_name: 'Stop', session_id: 's1' }).out).toBe('');
    });

    it('shows a second change that shares its time with the shown one, and only that one', () => {
      const f = fixture();
      f.journal(moveRow(T0 + 5, 's1', 'a', 'b', 'benched') + moveRow(T0 + 5, 's1', 'b', 'a', 'benched'));
      expect(message(f.run({ hook_event_name: 'Stop', session_id: 's1' }).out).split('\n')).toHaveLength(2);
      f.append(moveRow(T0 + 5, 's1', 'a', 'b', 'benched'));
      expect(message(f.run({ hook_event_name: 'Stop', session_id: 's1' }).out)).toBe('account changed from a to b');
    });

    it('records the cursor under the session name', () => {
      const f = fixture();
      f.journal(moveRow(T0, 's9', 'a', 'b', 'benched'));
      f.run({ hook_event_name: 'Stop', session_id: 's9' });
      expect(JSON.parse(readFileSync(join(f.accounts, 'cursors', 's9'), 'utf8'))).toEqual({ t: iso(T0), n: 1 });
    });

    it('ignores a session name that is not a valid session name', () => {
      const f = fixture();
      f.journal(moveRow(T0, 'x', 'a', 'b', 'benched'));
      expect(f.run({ hook_event_name: 'Stop', session_id: '../x' }).out).toBe('');
      expect(existsSync(join(f.accounts, 'cursors'))).toBe(false);
    });

    it('says the gateway could not be restarted when the session names no profile', () => {
      const f = fixture();
      const proxy = join(f.accounts, '..', 'proxy');
      mkdirSync(proxy, { recursive: true, mode: 0o700 });
      writeFileSync(join(proxy, 'proxy.pid'), `${DEAD_PID}\n`);
      writeFileSync(join(proxy, 'proxy.port'), '41999\n');
      const r = f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, { OMC_ACCOUNT_POOL: 'anthropic' });
      expect(message(r.out)).toBe('The account gateway is not running and could not be restarted.');
    });

    it('prints the change and ends with exit 0 when the cursor cannot be written (a file named cursors is in the way)', () => {
      const f = fixture();
      f.journal(moveRow(T0, 's1', 'a', 'b', 'benched'));
      writeFileSync(join(f.accounts, 'cursors'), 'not a directory\n');
      const r = f.run({ hook_event_name: 'Stop', session_id: 's1' });
      expect(r.status).toBe(0);
      expect(message(r.out)).toBe('account changed from a to b');
    });

    it('records a failed restart in a stamp file: a prompt within a minute of it does not start the gateway again, an older stamp does', () => {
      const f = fixture();
      const proxy = join(f.accounts, '..', 'proxy');
      mkdirSync(proxy, { recursive: true, mode: 0o700 });
      writeFileSync(join(proxy, 'proxy.pid'), `${DEAD_PID}\n`);
      writeFileSync(join(proxy, 'proxy.port'), '41999\n');
      // The profile file does not exist, so `provider-proxy.mjs start` really runs and fails: a restart that is attempted leaves the stamp behind.
      const failing = { OMC_ACCOUNT_POOL: 'anthropic', OMC_ACCOUNTS_PROFILE: 'acme', OMC_PROVIDER_PROFILES_FILE: join(f.dir, 'missing.jsonc') };
      const stamp = join(f.accounts, 'gateway-restart-failed');
      const down = 'The account gateway is not running and could not be restarted.';
      const first = f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, failing);
      expect(message(first.out)).toBe(down);
      expect(existsSync(stamp)).toBe(true);
      // A stamp 30 s old: the prompt answers at once and writes nothing, so the stamp keeps its time (a restart would write it anew).
      const recent = new Date(Date.now() - 30_000);
      utimesSync(stamp, recent, recent);
      const second = f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, failing);
      expect(message(second.out)).toBe(down);
      expect(Math.abs(statSync(stamp).mtimeMs - recent.getTime())).toBeLessThan(1000);
      // A stamp older than a minute: the prompt tries the start again, which fails again, and the stamp is written anew.
      const old = new Date(Date.now() - 120_000);
      utimesSync(stamp, old, old);
      const third = f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, failing);
      expect(message(third.out)).toBe(down);
      expect(statSync(stamp).mtimeMs).toBeGreaterThan(old.getTime() + 60_000);
    });

    it('leaves a running gateway alone', async () => {
      const f = fixture();
      const stub = stubProxyProcess(join(f.dir, 'stub-on'));
      const proxy = join(f.accounts, '..', 'proxy');
      mkdirSync(proxy, { recursive: true, mode: 0o700 });
      writeFileSync(join(proxy, 'proxy.pid'), `${stub.pid}\n`);
      writeFileSync(join(proxy, 'proxy.port'), '41998\n');
      writeFileSync(join(proxy, 'client-token'), `${TOKEN}\n`, { mode: 0o600 });
      try {
        expect(f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, { OMC_ACCOUNT_POOL: 'anthropic' }).out).toBe('');
      } finally {
        await stub.stop();
      }
    });

    it('restarts a gateway that is down with the session profile, says so, and keeps it up', () => {
      const f = fixture();
      const profilesFile = join(f.dir, 'providers.jsonc');
      writeFileSync(join(f.dir, 'alpha.key'), `${KEY}\n`, { mode: 0o600 });
      const profile = {
        baseUrl: 'https://llm.acme.example/anthropic',
        accounts: [{ id: 'alpha', label: 'alpha', type: 'api-key', key: { file: join(f.dir, 'alpha.key') } }],
        accountPool: { enabled: true },
        stateDir: join(f.dir, 'state'),
        shimNames: [],
        models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
        modelIdPrefixes: ['acme-'],
        roles: ['executor'],
        limits: { maxSessions: 6 },
      };
      writeFileSync(profilesFile, json({ defaultProfile: 'acme', profiles: { acme: profile } }), { mode: 0o600 });
      const env = {
        OMC_ACCOUNT_POOL: 'anthropic',
        OMC_ACCOUNTS_PROFILE: 'acme',
        OMC_PROVIDER_PROFILES_FILE: profilesFile,
        OMC_PROVIDER_STATE_DIR: join(f.dir, 'state'),
        // an OS-assigned port: the default 33177 may be the port of a gateway the developer runs
        OMC_PROVIDER_PROXY_PORT: '0',
      };
      const full = { ...f.env, ...env };
      const { profile: loaded } = loadProfile(full);
      const proxyDir = statePath(loaded, full, 'proxy');
      try {
        const restarted = f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, env);
        expect(restarted.status).toBe(0);
        expect(message(restarted.out)).toBe('The account gateway was restarted.');
        expect(readClient(proxyDir)).not.toBeNull();
        expect(f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, env).out).toBe('');
      } finally {
        spawnSync(process.execPath, [PROXY, 'stop', '--profile', 'acme'], { env: full, encoding: 'utf8', timeout: 20000 });
      }
    });
  });

  describe('StopFailure', () => {
    it('appends one row and returns only the terminal sequences', () => {
      const f = fixture();
      const secret = 'A'.repeat(48);
      const r = f.run(
        { hook_event_name: 'StopFailure', session_id: 's1', error: 'rate_limit', error_details: `quota ${secret}` },
        { OMC_ACCOUNTS_WORKER_ID: 'worker-1' },
      );
      expect(r.status).toBe(0);
      const out = JSON.parse(r.out);
      expect(Object.keys(out)).toEqual(['terminalSequence']);
      expect(out.terminalSequence).toContain('\x1b]777;notify;');
      expect(out.terminalSequence).toContain('\x1b]9;');
      expect(out.terminalSequence.endsWith('\x07')).toBe(true);
      expect(out.terminalSequence).not.toContain('s1');
      const text = readFileSync(join(f.accounts, 'failures.jsonl'), 'utf8');
      expect(text.trim().split('\n')).toHaveLength(1);
      expect(JSON.parse(text)).toMatchObject({ session_id: 's1', error: 'rate_limit', worker_id: 'worker-1' });
      expect(text).not.toContain(secret);
    });

    it('prints the notice before the row waits for the pool lock, and appends the row once the lock is free', async () => {
      const f = fixture();
      // A live owner holds the pool lock (its pid is this test process, its time is fresh): the hook waits for it before it appends.
      const lock = join(f.accounts, '.lock');
      writeFileSync(lock, json({ pid: process.pid, ts: Date.now(), token: 'held-by-test' }));
      const child = spawn(process.execPath, [HOOK], { env: f.env, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stdin.end(json({ hook_event_name: 'StopFailure', session_id: 's1', error: 'rate_limit' }));
      const deadline = Date.now() + 15_000;
      while (!out.endsWith('\n') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      // The notice is out while the hook still waits for the lock: no row yet.
      expect(JSON.parse(out).terminalSequence).toContain('\x1b]9;');
      expect(existsSync(join(f.accounts, 'failures.jsonl'))).toBe(false);
      rmSync(lock, { force: true });
      const status = await new Promise((resolve) => child.on('exit', resolve));
      expect(status).toBe(0);
      expect(JSON.parse(readFileSync(join(f.accounts, 'failures.jsonl'), 'utf8').trim())).toMatchObject({ session_id: 's1', error: 'rate_limit' });
    }, 30_000);

    it('records an error code that is not a plain word as unknown', () => {
      const f = fixture();
      f.run({ hook_event_name: 'StopFailure', session_id: 's1', error: 'Rate Limit!' });
      expect(JSON.parse(readFileSync(join(f.accounts, 'failures.jsonl'), 'utf8').trim()).error).toBe('unknown');
    });
  });

  describe('rate limit in a session without the gateway', () => {
    const ACCOUNTS = require('../../../scripts/provider/lib/accounts.cjs');
    // A profile of two accounts with a state directory of the case; the hook reads the profile named by OMC_ACCOUNTS_PROFILE.
    function pool(f) {
      const keyFile = join(f.dir, 'main.token');
      writeFileSync(keyFile, 'FAKE-KEY-NOTICE-0001\n', { mode: 0o600 });
      const providers = join(f.dir, 'providers.jsonc');
      const account = (id) => ({ id, label: id, type: 'oauth-token', key: { file: keyFile } });
      const profile = {
        baseUrl: 'https://llm.acme.example/anthropic',
        accounts: [account('main'), account('spare')],
        accountPool: { enabled: true },
        stateDir: join(f.dir, 'state'),
        shimNames: [],
        models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
        modelIdPrefixes: ['acme-'],
        roles: ['executor'],
        limits: { maxSessions: 6 },
      };
      writeFileSync(providers, json({ defaultProfile: 'acme', profiles: { acme: profile } }), { mode: 0o600 });
      const hookEnv = { OMC_PROVIDER_PROFILES_FILE: providers, OMC_ACCOUNTS_PROFILE: 'acme' };
      const { profile: loaded } = loadProfile({ ...f.env, ...hookEnv });
      return { ...f, loaded, hookEnv, env: { ...f.env, ...hookEnv } };
    }
    const rateLimit = (session) => ({ hook_event_name: 'StopFailure', session_id: session, error: 'rate_limit' });

    it('writes one notice row with the next account and a terminal sequence that carries the resume command', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      const r = p.run(rateLimit('s1'), p.hookEnv);
      expect(r.status).toBe(0);
      const file = join(p.accounts, 'notices', 's1.json');
      const text = readFileSync(file, 'utf8');
      expect(text.trim().split('\n')).toHaveLength(1);
      const notice = JSON.parse(text);
      expect(notice).toMatchObject({ session_id: 's1', error: 'rate_limit', account: 'main', next: 'spare' });
      expect(notice.command).toContain('--resume-on spare --session s1');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const sequence = JSON.parse(r.out).terminalSequence;
      expect(sequence).toContain(`\x1b]2;${notice.command}\x07`);
      expect(sequence).toContain('OMC: account limit reached, the status line names the free account and the file with the resume command');
      expect(text).not.toContain('FAKE-KEY');
      expect(sequence).not.toContain('FAKE-KEY');
      expect(JSON.parse(readFileSync(join(p.accounts, 'failures.jsonl'), 'utf8')).error).toBe('rate_limit');
    });

    it('writes no notice in a gateway session, where the gateway moves the requests', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      const r = p.run(rateLimit('s1'), { ...p.hookEnv, OMC_ACCOUNT_POOL: 'anthropic' });
      expect(existsSync(join(p.accounts, 'notices'))).toBe(false);
      expect(JSON.parse(r.out).terminalSequence).not.toContain('\x1b]2;');
    });

    it('names no next account when every account is benched, and keeps the plain terminal sequence', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      for (const account of ['main', 'spare']) ACCOUNTS.markFailure(p.loaded, p.env, { account, reason: 'retry_after', resetAt: Date.now() + 3_600_000 });
      const r = p.run(rateLimit('s1'), p.hookEnv);
      const notice = JSON.parse(readFileSync(join(p.accounts, 'notices', 's1.json'), 'utf8'));
      expect(notice).toMatchObject({ account: 'main', next: null, command: null });
      expect(JSON.parse(r.out).terminalSequence).not.toContain('\x1b]2;');
    });

    it('writes the resume command alone to notices/<session>.txt, with the rights of the notice, and the Stop hook removes it with the notice', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      p.run(rateLimit('s1'), p.hookEnv);
      const notice = JSON.parse(readFileSync(join(p.accounts, 'notices', 's1.json'), 'utf8'));
      const file = join(p.accounts, 'notices', 's1.txt');
      expect(notice.command).toContain('--resume-on spare --session s1');
      expect(readFileSync(file, 'utf8')).toBe(`${notice.command}\n`);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      p.run({ hook_event_name: 'Stop', session_id: 's1' }, p.hookEnv);
      expect(existsSync(file)).toBe(false);
    });

    it('removes the notice when the session ends a turn', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      p.run(rateLimit('s1'), p.hookEnv);
      expect(existsSync(join(p.accounts, 'notices', 's1.json'))).toBe(true);
      p.run({ hook_event_name: 'Stop', session_id: 's1' }, p.hookEnv);
      expect(existsSync(join(p.accounts, 'notices', 's1.json'))).toBe(false);
    });

    it('prints the command while another process holds the pool lock: the notice is not written under the lock', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      // A live owner (this test process, a fresh time) holds the pool lock for the whole run: the notice must not wait for it.
      writeFileSync(join(p.accounts, '.lock'), json({ pid: process.pid, ts: Date.now(), token: 'held-by-test' }));
      const r = p.run(rateLimit('s1'), p.hookEnv);
      expect(r.status).toBe(0);
      const notice = JSON.parse(readFileSync(join(p.accounts, 'notices', 's1.json'), 'utf8'));
      expect(notice.command).toContain('--resume-on spare --session s1');
      expect(JSON.parse(r.out).terminalSequence).toContain(`\x1b]2;${notice.command}\x07`);
    }, 60_000);

    it('a rate limit of a Claude pool worker (OMC_ACCOUNTS_WORKER_ID set) writes no notice and benches nothing; its failure row carries the worker id', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      const r = p.run(rateLimit('s1'), { ...p.hookEnv, OMC_ACCOUNTS_WORKER_ID: 'worker-1' });
      expect(r.status).toBe(0);
      expect(existsSync(join(p.accounts, 'notices'))).toBe(false);
      expect(JSON.parse(readFileSync(join(p.accounts, 'failures.jsonl'), 'utf8'))).toMatchObject({ session_id: 's1', worker_id: 'worker-1' });
      expect(ACCOUNTS.status(p.loaded, p.env, { now: Date.now() }).accounts.every((account) => account.benched.length === 0)).toBe(true);
    });

    it('a notice write sweeps the notices of other sessions that are older than an hour, and keeps the fresh ones', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      const dir = join(p.accounts, 'notices');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const old = join(dir, 'gone-session.json');
      writeFileSync(old, '{}\n', { mode: 0o600 });
      const twoHours = new Date(Date.now() - 2 * 3600_000);
      utimesSync(old, twoHours, twoHours);
      writeFileSync(join(dir, 'other-session.json'), '{}\n', { mode: 0o600 });
      p.run(rateLimit('s1'), p.hookEnv);
      expect(existsSync(old)).toBe(false);
      expect(existsSync(join(dir, 'other-session.json'))).toBe(true);
      expect(existsSync(join(dir, 's1.json'))).toBe(true);
    });

    it('a rate limit benches the account that hit it, so the next choice does not offer it', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      p.run(rateLimit('s1'), p.hookEnv);
      const main = ACCOUNTS.status(p.loaded, p.env, { now: Date.now() }).accounts.find((account) => account.id === 'main');
      expect(main.benched).toEqual([expect.objectContaining({ model: null, reason: 'rate_limit' })]);
      expect(ACCOUNTS.next(p.loaded, p.env, { session: 's2' })).toMatchObject({ ok: true, account: 'spare' });
    });

    it('a rate limit benches the account when the account has a bench for one model only: the account-wide bench is written', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      ACCOUNTS.markFailure(p.loaded, p.env, { account: 'main', model: 'sonnet', reason: 'rate_limit', resetAt: Date.now() + 3_600_000 });
      p.run(rateLimit('s1'), p.hookEnv);
      const main = ACCOUNTS.status(p.loaded, p.env, { now: Date.now() }).accounts.find((account) => account.id === 'main');
      expect(main.benched).toEqual(expect.arrayContaining([expect.objectContaining({ model: null, reason: 'rate_limit' })]));
      expect(ACCOUNTS.next(p.loaded, p.env, { session: 's2' })).toMatchObject({ ok: true, account: 'spare' });
    });

    it('a rate limit keeps an account-wide bench of one hour set by another reason (retry_after), it does not shorten it to the notice bench', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      const resetAt = Date.now() + 3_600_000;
      ACCOUNTS.markFailure(p.loaded, p.env, { account: 'main', reason: 'retry_after', resetAt });
      p.run(rateLimit('s1'), p.hookEnv);
      const main = ACCOUNTS.status(p.loaded, p.env, { now: Date.now() }).accounts.find((account) => account.id === 'main');
      expect(main.benched).toEqual([expect.objectContaining({ model: null, reason: 'retry_after' })]);
      expect(main.benched[0].reset).toBeGreaterThanOrEqual(resetAt - 1_000);
    });

    it('a rate limit replaces an account-wide bench that ends sooner than the notice bench', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      ACCOUNTS.markFailure(p.loaded, p.env, { account: 'main', reason: 'throttle_limit', resetAt: Date.now() + 60_000 });
      p.run(rateLimit('s1'), p.hookEnv);
      const main = ACCOUNTS.status(p.loaded, p.env, { now: Date.now() }).accounts.find((account) => account.id === 'main');
      expect(main.benched).toEqual([expect.objectContaining({ model: null, reason: 'rate_limit' })]);
      expect(main.benched[0].reset).toBeGreaterThanOrEqual(Date.now() + 4 * 60_000);
    });

    it('a session whose account left the profile still gets the next free account in its notice', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      // The session is on main; main is then removed from the profile (the profile file, not the state).
      const providers = join(p.dir, 'providers.jsonc');
      const config = JSON.parse(readFileSync(providers, 'utf8'));
      config.profiles.acme.accounts = config.profiles.acme.accounts.filter((entry) => entry.id !== 'main');
      writeFileSync(providers, json(config), { mode: 0o600 });
      const r = p.run(rateLimit('s1'), p.hookEnv);
      expect(r.status).toBe(0);
      const notice = JSON.parse(readFileSync(join(p.accounts, 'notices', 's1.json'), 'utf8'));
      expect(notice).toMatchObject({ account: 'main', next: 'spare' });
      expect(notice.command).toContain('--resume-on spare --session s1');
    });

    it('writes no notice for an error other than rate_limit', () => {
      const p = pool(fixture());
      ACCOUNTS.select(p.loaded, p.env, { session: 's1' });
      p.run({ hook_event_name: 'StopFailure', session_id: 's1', error: 'billing_error' }, p.hookEnv);
      expect(existsSync(join(p.accounts, 'notices'))).toBe(false);
    });
  });
});

describe('StopFailure rows and the files they share: rotation of failures.jsonl and the sweep of cursors/', () => {
  let tmp;
  let counter = 0;
  beforeAll(() => {
    tmp = makeTmp('accounts-notice-files-');
  });
  afterAll(() => tmp.cleanup());

  function fixture() {
    counter += 1;
    const dir = join(tmp.dir, `c${counter}`);
    const home = join(dir, 'home');
    const accounts = join(dir, 'state', 'accounts');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(accounts, { recursive: true, mode: 0o700 });
    const env = { PATH: process.env.PATH, HOME: home, OMC_ACCOUNTS_STATE_DIR: accounts };
    const run = (payload) => {
      const r = spawnSync(process.execPath, [HOOK], { input: json(payload), env, encoding: 'utf8', timeout: 45000 });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };
    return { accounts, run };
  }

  it('rotates failures.jsonl when a row would pass 1 MB: the newest half of the rows is kept, and the new row comes last', () => {
    const f = fixture();
    const rows = Array.from({ length: 1100 }, (_, i) => `${json({ t: iso(T0 + i), session_id: 's1', error: 'rate_limit', error_details: `row-${i}-${'x'.repeat(980)}` })}\n`);
    writeFileSync(join(f.accounts, 'failures.jsonl'), rows.join(''), { mode: 0o600 });
    expect(statSync(join(f.accounts, 'failures.jsonl')).size).toBeGreaterThan(1024 * 1024);
    const r = f.run({ hook_event_name: 'StopFailure', session_id: 's1', error: 'rate_limit', error_details: 'new-row' });
    expect(r.status).toBe(0);
    const kept = readFileSync(join(f.accounts, 'failures.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(kept.length).toBe(551);
    expect(kept[0].error_details.startsWith('row-550-')).toBe(true);
    expect(kept.at(-1).error_details).toBe('new-row');
    expect(kept.some((row) => row.error_details.startsWith('row-0-'))).toBe(false);
  });

  it('a cursor write sweeps the cursors of sessions untouched for 30 days and keeps the fresh ones', () => {
    const f = fixture();
    writeFileSync(join(f.accounts, 'journal.jsonl'), moveRow(T0, 'now-session', 'a', 'b', 'benched'));
    const cursors = join(f.accounts, 'cursors');
    mkdirSync(cursors, { recursive: true, mode: 0o700 });
    writeFileSync(join(cursors, 'old-session'), `${json({ t: iso(T0 - 1), n: 1 })}\n`);
    const old = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(join(cursors, 'old-session'), old, old);
    writeFileSync(join(cursors, 'fresh-session'), `${json({ t: iso(T0 - 1), n: 1 })}\n`);
    const r = f.run({ hook_event_name: 'Stop', session_id: 'now-session' });
    expect(r.status).toBe(0);
    expect(existsSync(join(cursors, 'now-session'))).toBe(true);
    expect(existsSync(join(cursors, 'fresh-session'))).toBe(true);
    expect(existsSync(join(cursors, 'old-session'))).toBe(false);
  });

  it('a swept cursor does not repeat the changes of its session: with no cursor, only the changes of the sweep window are shown', () => {
    const f = fixture();
    const now = Date.now();
    const old = now - 40 * 86_400_000;
    // Session sess-a had its last change shown 40 days ago. Session sess-b changes, and its cursor write sweeps sess-a's cursor. Then sess-a changes again.
    writeFileSync(join(f.accounts, 'journal.jsonl'), [
      moveRow(old, 'sess-a', 'x', 'a', 'benched'),
      moveRow(now - 2 * 3_600_000, 'sess-b', 'c', 'd', 'benched'),
      moveRow(now - 1_800_000, 'sess-a', 'a', 'b', 'benched'),
    ].join(''));
    const cursors = join(f.accounts, 'cursors');
    mkdirSync(cursors, { recursive: true, mode: 0o700 });
    writeFileSync(join(cursors, 'sess-a'), `${json({ t: iso(old), n: 1 })}\n`);
    utimesSync(join(cursors, 'sess-a'), new Date(old), new Date(old));
    expect(f.run({ hook_event_name: 'Stop', session_id: 'sess-b' }).status).toBe(0);
    expect(existsSync(join(cursors, 'sess-a'))).toBe(false);
    const r = f.run({ hook_event_name: 'Stop', session_id: 'sess-a' });
    expect(r.status).toBe(0);
    expect(message(r.out)).toBe('account changed from a to b');
  });
});

describe('accounts-view', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('accounts-view-');
  });
  afterAll(() => tmp.cleanup());

  const FULL = [
    moveRow(T0, 's1', null, 'a', 'first'),
    row(T0 + 1, { session: 's1', from: 'a', to: null, reason: 'unpin', reset: null }),
    row(T0 + 2, { session: 's1', from: null, to: 'b', reason: 'pin' }),
    row(T0 + 3, { session: 's1', from: 'b', to: null, reason: 'release' }),
    benchRow(T0 + 4, 'a', 'billing', T0 + 9_000_000),
    moveRow(T0 + 5, 's1', 'a', 'b', 'benched'),
    benchRow(T0 + 6, 'b', 'forbidden', T0 - 1),
    moveRow(T0 + 7, 's1', 'b', 'a', 'pinned'),
  ].join('');

  it('reads the changes of one session; pins, releases and first picks are not changes; the cause is the bench in force', () => {
    const dir = join(tmp.dir, 'journal-case');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'journal.jsonl'), FULL);
    const changes = view.changesOf(view.readJournal(dir), 's1');
    expect(changes.map((c) => [c.from, c.to, c.cause])).toEqual([['a', 'b', 'billing'], ['b', 'a', null]]);
    expect(changes[0].reset).toBe(T0 + 9_000_000);
    expect(changes[1].reset).toBeNull();
    expect(view.changesOf(view.readJournal(dir), 'other')).toEqual([]);
  });

  it('names the bench in force for a change: the newest bench of that account that still lasts, past any newer bench that has expired', () => {
    const rows = [
      benchRow(T0, 'a', 'retry_after', T0 + 5_000_000),
      benchRow(T0 + 1, 'a', 'billing', T0 - 1),
      benchRow(T0 + 2, 'b', 'forbidden', T0 + 9_000_000),
      moveRow(T0 + 3, 's1', 'a', 'b', 'benched'),
    ].map((line) => JSON.parse(line));
    expect(view.changesOf(rows, 's1')).toEqual([{ t: iso(T0 + 3), from: 'a', to: 'b', reason: 'benched', cause: 'retry_after', reset: T0 + 5_000_000 }]);
  });

  it('reads the rotated journal before the current one', () => {
    const dir = join(tmp.dir, 'rotated-case');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'journal.jsonl.1'), moveRow(T0, 's1', 'a', 'b', 'benched'));
    writeFileSync(join(dir, 'journal.jsonl'), moveRow(T0 + 1, 's1', 'b', 'a', 'benched'));
    expect(view.readJournal(dir).map((r) => r.to)).toEqual(['b', 'a']);
  });

  it('phrases a change in words with ids only', () => {
    expect(view.changeText({ t: iso(T0), from: 'a', to: 'b', reason: 'benched', cause: 'retry_after', reset: T0 + 60_000 })).toBe(
      `account changed from a to b, reason: limit, reset: ${view.formatTime(T0 + 60_000)}`,
    );
    expect(view.changeText({ t: iso(T0), from: 'b', to: 'a', reason: 'pinned', cause: null, reset: null })).toBe(
      'account changed from b to a (back to the pinned account)',
    );
    expect(view.causeWord('auth_rejected')).toBe('auth rejected');
    expect(view.causeWord('rate_limit')).toBe('limit');
    expect(view.causeWord('something_new')).toBe('something_new');
  });

  it('shows the changes after the cursor, and counts the ones that share the cursor time', () => {
    const changes = [
      { t: iso(T0), from: 'a', to: 'b', reason: 'benched', cause: null, reset: null },
      { t: iso(T0 + 1), from: 'b', to: 'a', reason: 'benched', cause: null, reset: null },
      { t: iso(T0 + 1), from: 'a', to: 'b', reason: 'benched', cause: null, reset: null },
    ];
    expect(view.unseenChanges(changes, null)).toHaveLength(3);
    expect(view.cursorAfter(changes)).toEqual({ t: iso(T0 + 1), n: 2 });
    expect(view.unseenChanges(changes, { t: iso(T0 + 1), n: 2 })).toHaveLength(0);
    expect(view.unseenChanges(changes, { t: iso(T0 + 1), n: 1 })).toHaveLength(1);
    expect(view.unseenChanges(changes, { t: iso(T0), n: 1 })).toHaveLength(2);
    expect(view.cursorAfter([])).toBeNull();
  });

  it('reads the session account, its mode and a bench still in force', () => {
    const state = {
      sessions: {
        s1: { account: 'a', pin: { account: 'a', strict: false } },
        s2: { account: 'b', pin: { account: 'b', strict: true } },
        s3: { account: 'b' },
      },
      bench: { accounts: { a: { until: T0 + 10, reason: 'retry_after', reset: T0 + 10 }, b: { until: T0 - 10, reason: 'billing', reset: T0 - 10 } }, models: {} },
    };
    expect(view.sessionAccount(state, 's1', T0)).toEqual({ account: 'a', mode: 'soft', benched: { reason: 'retry_after', reset: T0 + 10 } });
    expect(view.sessionAccount(state, 's2', T0)).toEqual({ account: 'b', mode: 'hard', benched: null });
    expect(view.sessionAccount(state, 's3', T0)).toEqual({ account: 'b', mode: 'auto', benched: null });
    expect(view.sessionAccount(state, 'missing', T0)).toEqual({ account: null, mode: 'auto', benched: null });
    expect(view.sessionAccount(null, 's1', T0)).toEqual({ account: null, mode: 'auto', benched: null });
  });
});
