/* global process */
// Account pool notices (scripts/accounts-notice.mjs) and the reading of the pool journal (scripts/lib/accounts-view.mjs). The hook runs as
// hooks/hooks.json runs it: a node process with the event on stdin. The gateway restart uses the real provider-proxy.mjs (a detached server
// on the fixed port, stopped at the end of its case); no upstream is contacted.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const T0 = Date.parse('2026-12-16T10:00:00.000Z');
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

    it('records a failed restart in a stamp file: the next prompt answers at once with the same message', () => {
      const f = fixture();
      const proxy = join(f.accounts, '..', 'proxy');
      mkdirSync(proxy, { recursive: true, mode: 0o700 });
      writeFileSync(join(proxy, 'proxy.pid'), `${DEAD_PID}\n`);
      writeFileSync(join(proxy, 'proxy.port'), '41999\n');
      const first = f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, { OMC_ACCOUNT_POOL: 'anthropic' });
      expect(message(first.out)).toBe('The account gateway is not running and could not be restarted.');
      expect(existsSync(join(f.accounts, 'gateway-restart-failed'))).toBe(true);
      const started = Date.now();
      const second = f.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1' }, { OMC_ACCOUNT_POOL: 'anthropic' });
      expect(message(second.out)).toBe('The account gateway is not running and could not be restarted.');
      expect(Date.now() - started).toBeLessThan(20_000);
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
        { OMC_TEAM_WORKER: 'team/worker-1' },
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
      expect(JSON.parse(text)).toMatchObject({ session_id: 's1', error: 'rate_limit', worker_id: 'team/worker-1' });
      expect(text).not.toContain(secret);
    });

    it('records an error code that is not a plain word as unknown', () => {
      const f = fixture();
      f.run({ hook_event_name: 'StopFailure', session_id: 's1', error: 'Rate Limit!' });
      expect(JSON.parse(readFileSync(join(f.accounts, 'failures.jsonl'), 'utf8').trim()).error).toBe('unknown');
    });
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
