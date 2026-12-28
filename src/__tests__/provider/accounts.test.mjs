/* global process */
// Account pool core: sticky selection, soft pin, benches per account and per model, exhaustion, the state lock across
// processes, the read rule, the write-only-on-change rule, journal rotation and session pruning. Fixtures use key
// references by name only; nothing here reads a key or opens a network connection.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const accounts = require(join(LIB, 'accounts.cjs'));
const { loadProfile } = require(join(LIB, 'profile.cjs'));

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 16, 12, 0, 0);

const account = (id, extra = {}) => ({ id, label: `label-${id}`, type: 'api-key', key: { env: `KEY_${id.toUpperCase()}` }, ...extra });

// The code a rejected call throws, or null when it does not throw.
const codeOf = (fn) => {
  try {
    fn();
    return null;
  } catch (error) {
    return error.code;
  }
};

const pathsOf = (dir) => ({
  accounts: join(dir, 'state', 'accounts'),
  state: join(dir, 'state', 'accounts', 'state.json'),
  journal: join(dir, 'state', 'accounts', 'journal.jsonl'),
});
const readState = (dir) => JSON.parse(readFileSync(pathsOf(dir).state, 'utf8'));
const readJournal = (dir) => readFileSync(pathsOf(dir).journal, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));

// Writes a profile whose pool is the given accounts; the pool settings are the defaults unless overridden.
function fixture(dir, list = [account('a'), account('b')], accountPool = {}) {
  mkdirSync(dir, { recursive: true });
  const { env } = writeProfile(dir, { apiKey: undefined, accounts: list, accountPool });
  return { dir, env, profile: loadProfile(env).profile };
}

// A child process that runs a body against the same profile and state (LIB is the library directory), for the cross-process tests.
function runChild(dir, body, env) {
  const script = join(dir, `child-${Math.random().toString(36).slice(2, 8)}.cjs`);
  writeFileSync(script, `const LIB = process.argv[2];\n${body}\n`, { mode: 0o600 });
  return new Promise((done) => {
    const child = spawn(process.execPath, [script, LIB], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code) => done({ code, stderr }));
  });
}

describe.skipIf(process.platform === 'win32')('account pool core', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-accounts-core-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('keeps one session on one account in 10 of 10 selections', () => {
    const f = fixture(join(tmp.dir, 'sticky'));
    const picks = Array.from({ length: 10 }, () => accounts.select(f.profile, f.env, { session: 's1', now: T0 }));
    expect(picks.every((p) => p.ok && p.account === 'a')).toBe(true);
    expect(picks[0].reason).toBe('first');
    expect(picks.slice(1).every((p) => p.reason === 'sticky')).toBe(true);
  });

  it('gives each worker lease the account with the fewest live leases, then list order', () => {
    const f = fixture(join(tmp.dir, 'lease-spread'));
    const first = accounts.lease(f.profile, f.env, { owner: 'worker-1', pid: process.pid, now: T0 });
    const second = accounts.lease(f.profile, f.env, { owner: 'worker-2', pid: process.pid, now: T0 });
    expect([first.account, second.account]).toEqual(['a', 'b']);
    expect(readState(f.dir).leases['worker-2']).toMatchObject({ account: 'b', pid: process.pid });
  });

  it('drops the lease of a dead process before it counts the leases of the next choice', () => {
    const f = fixture(join(tmp.dir, 'lease-dead'));
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    expect(accounts.lease(f.profile, f.env, { owner: 'live-1', pid: process.pid, now: T0 }).account).toBe('a');
    // A lease of a process that has ended, on account b: it must not count against b.
    const state = readState(f.dir);
    state.leases['dead-1'] = { account: 'b', pid: dead, startedAt: T0 };
    writeFileSync(pathsOf(f.dir).state, `${JSON.stringify(state)}\n`);
    expect(accounts.lease(f.profile, f.env, { owner: 'live-2', pid: process.pid, now: T0 }).account).toBe('b');
    expect(readState(f.dir).leases['dead-1']).toBeUndefined();
  });

  it('orders the pool by priority, then by list order, lower value first', () => {
    const f = fixture(join(tmp.dir, 'priority'), [account('c'), account('b', { priority: 2 }), account('a', { priority: 1 })]);
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 }).account).toBe('a');
    expect(accounts.select(f.profile, f.env, { session: 's2', now: T0 }).account).toBe('a');
  });

  it('moves a session off a benched account and keeps it there after the reset; a new session takes the free account', () => {
    const f = fixture(join(tmp.dir, 'bench'));
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 }).account).toBe('a');
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'a', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    const moved = accounts.select(f.profile, f.env, { session: 's1', now: T0 + 1 });
    expect(moved).toEqual({ ok: true, account: 'b', reason: 'benched' });
    const afterReset = accounts.select(f.profile, f.env, { session: 's1', now: T0 + 2 * HOUR });
    expect(afterReset).toEqual({ ok: true, account: 'b', reason: 'sticky' });
    expect(accounts.select(f.profile, f.env, { session: 's2', now: T0 + 2 * HOUR }).account).toBe('a');
  });

  it('a per-model bench blocks one of two models and leaves the other model on the account', () => {
    const f = fixture(join(tmp.dir, 'model-bench'));
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'a', model: 'opus', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's2', model: 'opus', now: T0 }).account).toBe('b');
    expect(accounts.select(f.profile, f.env, { session: 's3', model: 'sonnet', now: T0 }).account).toBe('a');
  });

  it('returns exhausted with the nearest reset when every account is benched', () => {
    const f = fixture(join(tmp.dir, 'exhausted'));
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'a', reason: 'quota', resetAt: T0 + 5 * HOUR, now: T0 });
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'b', reason: 'quota', resetAt: T0 + 2 * HOUR, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's2', now: T0 })).toEqual({ ok: false, reason: 'exhausted', resetAt: T0 + 2 * HOUR, account: 'b' });
  });

  it('a role pick takes a free account that declares the role, writes nothing, and reports no free role account when all of them are benched', () => {
    const f = fixture(join(tmp.dir, 'roles'), [account('a', { roles: ['executor'] }), account('b', { roles: ['critic'] })]);
    expect(accounts.select(f.profile, f.env, { session: null, role: 'critic', now: T0 })).toEqual({ ok: true, account: 'b', reason: 'first' });
    expect(accounts.select(f.profile, f.env, { session: null, role: 'executor', now: T0 })).toEqual({ ok: true, account: 'a', reason: 'first' });
    expect(existsSync(pathsOf(f.dir).state)).toBe(false);
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'b', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: null, role: 'critic', now: T0 + 1 }).ok).toBe(false);
    expect(accounts.select(f.profile, f.env, { session: null, role: 'reviewer', now: T0 + 1 }).ok).toBe(false);
  });

  it('a role pick does not apply to a pinned session: it answers pinned, and the session pick keeps the pin', () => {
    const f = fixture(join(tmp.dir, 'role-pin'), [account('a', { roles: ['executor'] }), account('b', { roles: ['critic'] })]);
    accounts.pin(f.profile, f.env, { session: 's1', account: 'b', now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', role: 'executor', now: T0 })).toEqual({ ok: false, reason: 'pinned' });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 })).toEqual({ ok: true, account: 'b', reason: 'pinned' });
  });

  it('soft pin: a pinned session gets the pinned account, moves to the next one when it is benched, and returns after the reset', () => {
    const f = fixture(join(tmp.dir, 'soft-pin'));
    accounts.pin(f.profile, f.env, { session: 's1', account: 'b', now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 })).toEqual({ ok: true, account: 'b', reason: 'pinned' });
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'b', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + 1 })).toEqual({ ok: true, account: 'a', reason: 'pinned_benched' });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + 2 * HOUR })).toEqual({ ok: true, account: 'b', reason: 'returned' });
    const rows = readJournal(f.dir).filter((r) => r.session === 's1');
    expect(rows.map((r) => r.reason)).toEqual(['pin', 'pinned', 'quota', 'pinned_benched', 'returned']);
  });

  it('strict pin never moves: when its account is benched the session is answered exhausted with that reset, and 13 parallel processes write one pinned_exhausted row', async () => {
    const f = fixture(join(tmp.dir, 'strict-pin'));
    accounts.pin(f.profile, f.env, { session: 's1', account: 'b', strict: true, now: T0 });
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'b', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    const body = `const p = require(LIB + '/profile.cjs'); const acc = require(LIB + '/accounts.cjs');\nconst pick = acc.select(p.loadProfile(process.env).profile, process.env, { session: 's1', now: ${T0} });\nif (pick.ok || pick.account !== 'b' || pick.resetAt !== ${T0 + HOUR}) process.exit(3);`;
    const runs = await Promise.all(Array.from({ length: 13 }, () => runChild(f.dir, body, f.env)));
    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    const exhausted = readJournal(f.dir).filter((r) => r.reason === 'pinned_exhausted');
    expect(exhausted).toEqual([expect.objectContaining({ session: 's1', from: 'b', reset: T0 + HOUR, source: 'select' })]);
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + 1 })).toEqual({ ok: false, reason: 'pinned_exhausted', resetAt: T0 + HOUR, account: 'b' });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + HOUR })).toEqual({ ok: true, account: 'b', reason: 'pinned' });
  }, 30_000);

  it('a global pin applies to every session without its own pin; a session pin overrides it; unpin with no session removes the global pin', () => {
    const f = fixture(join(tmp.dir, 'global-pin'));
    accounts.pin(f.profile, f.env, { account: 'b', now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 })).toEqual({ ok: true, account: 'b', reason: 'pinned' });
    expect(accounts.select(f.profile, f.env, { now: T0 })).toEqual({ ok: true, account: 'b', reason: 'pinned' });
    accounts.pin(f.profile, f.env, { session: 's2', account: 'a', now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's2', now: T0 })).toEqual({ ok: true, account: 'a', reason: 'pinned' });
    expect(readState(f.dir).globalPin).toEqual({ account: 'b', strict: false });
    accounts.unpin(f.profile, f.env, { now: T0 });
    expect(readState(f.dir).globalPin).toBeUndefined();
  });

  it('a strict pin whose account is only avoided after an infra failure (no bench) writes no pinned_exhausted row', () => {
    const f = fixture(join(tmp.dir, 'strict-avoid'));
    accounts.pin(f.profile, f.env, { session: 's1', account: 'b', strict: true, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's1', avoid: ['b'], now: T0 })).toEqual({ ok: false, reason: 'pinned_exhausted', resetAt: null, account: 'b' });
    expect(readJournal(f.dir).filter((r) => r.reason === 'pinned_exhausted')).toEqual([]);
  });

  it('isStrictPinned: the session pin wins over the global pin, so a soft session pin is not strict under a strict global pin', () => {
    const f = fixture(join(tmp.dir, 'strict-pinned'));
    expect(accounts.isStrictPinned(f.profile, f.env, 's1')).toBe(false);
    accounts.pin(f.profile, f.env, { account: 'b', strict: true, now: T0 });
    expect(accounts.isStrictPinned(f.profile, f.env, 's1')).toBe(true);
    expect(accounts.isStrictPinned(f.profile, f.env, null)).toBe(true);
    accounts.pin(f.profile, f.env, { session: 's1', account: 'a', now: T0 });
    expect(accounts.isStrictPinned(f.profile, f.env, 's1')).toBe(false);
    expect(accounts.isStrictPinned(f.profile, f.env, 's2')).toBe(true);
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 })).toEqual({ ok: true, account: 'a', reason: 'pinned' });
  });

  it('a repeated markFailure with the same reason and reset writes one journal row', () => {
    const f = fixture(join(tmp.dir, 'dedupe'));
    for (let i = 0; i < 13; i += 1) {
      accounts.markFailure(f.profile, f.env, { session: 's1', account: 'a', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    }
    expect(readJournal(f.dir).filter((r) => r.reason === 'quota')).toHaveLength(1);
  });

  it('markSuccess writes nothing when the state does not change', () => {
    const f = fixture(join(tmp.dir, 'quiet'));
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', usedPercent: 40, now: T0 });
    const before = statSync(pathsOf(f.dir).state, { bigint: true });
    for (let i = 0; i < 100; i += 1) {
      accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', usedPercent: 40.2, now: T0 });
    }
    const after = statSync(pathsOf(f.dir).state, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeNs).toBe(before.mtimeNs);
  });

  it('markSuccess writes when the throttle counter goes back to zero and when usage moves by a point', () => {
    const f = fixture(join(tmp.dir, 'counters'));
    expect(accounts.refuse(f.profile, f.env, { session: 's1', account: 'a', reason: 'throttle', now: T0 })).toEqual({ benched: false, until: null });
    expect(accounts.status(f.profile, f.env, { now: T0 }).accounts[0].throttle).toBe(1);
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', usedPercent: 40, now: T0 });
    expect(accounts.status(f.profile, f.env, { now: T0 }).accounts[0]).toMatchObject({ throttle: 0, usedPercent: 40 });
    const before = statSync(pathsOf(f.dir).state, { bigint: true });
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', usedPercent: 40.5, now: T0 });
    expect(statSync(pathsOf(f.dir).state, { bigint: true }).ino).toBe(before.ino);
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', usedPercent: 41.2, now: T0 });
    expect(accounts.status(f.profile, f.env, { now: T0 }).accounts[0].usedPercent).toBe(41.2);
  });

  it('throttle benches an account on the third refusal in a row, then the ladder grows to 2 and 5 minutes; a success starts it again', () => {
    const f = fixture(join(tmp.dir, 'throttle-ladder'));
    const refuse = (now) => accounts.refuse(f.profile, f.env, { session: 's1', account: 'a', reason: 'throttle', now });
    expect(refuse(T0).benched).toBe(false);
    expect(refuse(T0).benched).toBe(false);
    expect(refuse(T0)).toEqual({ benched: true, until: T0 + 30_000 });
    expect(refuse(T0 + 1)).toEqual({ benched: true, until: T0 + 30_000 });
    expect(accounts.select(f.profile, f.env, { session: 's2', now: T0 + 1 }).account).toBe('b');
    const back = T0 + 30_000 + 1;
    refuse(back);
    refuse(back);
    expect(refuse(back)).toEqual({ benched: true, until: back + 2 * 60_000 });
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', now: back + 3 * 60_000 });
    expect(refuse(back + 4 * 60_000).benched).toBe(false);
    expect(readJournal(f.dir).filter((r) => r.reason === 'throttle_limit')).toHaveLength(2);
  });

  it('forbidden benches an account for 10 minutes on the third 403 in a row; a success clears the count', () => {
    const f = fixture(join(tmp.dir, 'forbidden'));
    const refuse = (now) => accounts.refuse(f.profile, f.env, { session: 's1', account: 'a', reason: 'forbidden', now });
    refuse(T0);
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', now: T0 });
    refuse(T0);
    expect(refuse(T0).benched).toBe(false);
    expect(refuse(T0)).toEqual({ benched: true, until: T0 + 10 * 60_000 });
    expect(readJournal(f.dir).filter((r) => r.reason === 'forbidden')).toHaveLength(1);
  });

  it('a null session selects without writing a session entry, and avoid skips an account for that choice only', () => {
    const f = fixture(join(tmp.dir, 'null-session'));
    expect(accounts.select(f.profile, f.env, { session: null, now: T0 })).toEqual({ ok: true, account: 'a', reason: 'first' });
    expect(existsSync(pathsOf(f.dir).state)).toBe(false);
    expect(accounts.select(f.profile, f.env, { session: 's1', avoid: ['a'], now: T0 })).toEqual({ ok: true, account: 'b', reason: 'first' });
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 + 1 })).toEqual({ ok: true, account: 'b', reason: 'sticky' });
    expect(accounts.select(f.profile, f.env, { session: null, avoid: ['a', 'b'], now: T0 })).toEqual({ ok: false, reason: 'exhausted', resetAt: null, account: null });
  });

  it('a session that points at an account removed from the profile moves to an account still in it', () => {
    const dir = join(tmp.dir, 'removed');
    const before = fixture(dir, [account('a'), account('b')]);
    expect(accounts.select(before.profile, before.env, { session: 's1', now: T0 }).account).toBe('a');
    const after = fixture(dir, [account('b')]);
    expect(accounts.select(after.profile, after.env, { session: 's1', now: T0 + 1 })).toEqual({ ok: true, account: 'b', reason: 'benched' });
  });

  it('keeps the last quota answer of an account in a 0600 file and reads it back; a missing one reads as null', () => {
    const f = fixture(join(tmp.dir, 'last-quota'));
    expect(accounts.lastQuota(f.profile, f.env, 'a')).toBeNull();
    accounts.saveLastQuota(f.profile, f.env, 'a', { status: 429, headers: ['retry-after', '60'], body: '{}', resetAt: T0 });
    expect(accounts.lastQuota(f.profile, f.env, 'a')).toEqual({ status: 429, headers: ['retry-after', '60'], body: '{}', resetAt: T0 });
    expect(statSync(join(pathsOf(f.dir).accounts, 'last-quota', 'a.json')).mode & 0o777).toBe(0o600);
  });

  it('removes a session with no requests for sessionTtlDays at the next write, with its agents directory', () => {
    const f = fixture(join(tmp.dir, 'ttl'));
    accounts.markSuccess(f.profile, f.env, { session: 'old', account: 'a', now: T0 });
    const agentsOld = join(pathsOf(f.dir).accounts, 'agents', 'old');
    mkdirSync(agentsOld, { recursive: true });
    writeFileSync(join(agentsOld, 'agent.json'), '{}\n');
    accounts.markSuccess(f.profile, f.env, { session: 'keep', account: 'b', now: T0 + 14 * DAY });
    expect(Object.keys(readState(f.dir).sessions).sort()).toEqual(['keep', 'old']);
    accounts.markSuccess(f.profile, f.env, { session: 'new', account: 'a', now: T0 + 15 * DAY });
    expect(Object.keys(readState(f.dir).sessions).sort()).toEqual(['keep', 'new']);
    expect(existsSync(agentsOld)).toBe(false);
  });

  it('a pin refreshes the session it uses, so the write it makes keeps the session past sessionTtlDays', () => {
    const pinned = fixture(join(tmp.dir, 'touch-pin'));
    accounts.select(pinned.profile, pinned.env, { session: 's1', now: T0 });
    accounts.pin(pinned.profile, pinned.env, { session: 's1', account: 'b', strict: true, now: T0 + 15 * DAY });
    expect(readState(pinned.dir).sessions.s1).toMatchObject({ pin: { account: 'b', strict: true }, lastSeen: T0 + 15 * DAY });
  });

  it('a fallback record refreshes the session it uses, so the write it makes keeps the session past sessionTtlDays', () => {
    const fallback = fixture(join(tmp.dir, 'touch-fallback'));
    accounts.select(fallback.profile, fallback.env, { session: 's1', now: T0 });
    accounts.recordFallback(fallback.profile, fallback.env, { session: 's1', now: T0 + 15 * DAY });
    expect(readState(fallback.dir).sessions.s1).toMatchObject({ account: 'a', lastSeen: T0 + 15 * DAY });
  });

  it('an exhausted select refreshes the session it asks for, pinned or not, so the write it makes keeps the session past sessionTtlDays', () => {
    const exhausted = fixture(join(tmp.dir, 'touch-exhausted'));
    accounts.pin(exhausted.profile, exhausted.env, { session: 's1', account: 'b', strict: true, now: T0 });
    accounts.markFailure(exhausted.profile, exhausted.env, { account: 'b', reason: 'quota', resetAt: T0 + 16 * DAY, now: T0 });
    expect(accounts.select(exhausted.profile, exhausted.env, { session: 's1', now: T0 + 15 * DAY })).toMatchObject({ ok: false, reason: 'pinned_exhausted' });
    accounts.markSuccess(exhausted.profile, exhausted.env, { session: 's2', account: 'a', now: T0 + 15 * DAY });
    expect(Object.keys(readState(exhausted.dir).sessions).sort()).toEqual(['s1', 's2']);

    const plain = fixture(join(tmp.dir, 'touch-plain'));
    accounts.select(plain.profile, plain.env, { session: 's1', now: T0 });
    accounts.markFailure(plain.profile, plain.env, { account: 'a', reason: 'quota', resetAt: T0 + 16 * DAY, now: T0 });
    accounts.markFailure(plain.profile, plain.env, { account: 'b', reason: 'quota', resetAt: T0 + 16 * DAY, now: T0 });
    expect(accounts.select(plain.profile, plain.env, { session: 's1', now: T0 + 15 * DAY })).toMatchObject({ ok: false, reason: 'exhausted' });
    accounts.markSuccess(plain.profile, plain.env, { session: 's2', account: 'a', now: T0 + 15 * DAY });
    expect(Object.keys(readState(plain.dir).sessions).sort()).toEqual(['s1', 's2']);
  });

  it('rotates the journal past journalMaxBytes the way proxy.log rotates', () => {
    const f = fixture(join(tmp.dir, 'rotate'), undefined, { journalMaxBytes: 400 });
    for (let i = 0; i < 12; i += 1) accounts.pin(f.profile, f.env, { session: `s${i}`, account: 'a', now: T0 });
    expect(existsSync(`${pathsOf(f.dir).journal}.1`)).toBe(true);
    expect(statSync(pathsOf(f.dir).journal).size).toBeLessThanOrEqual(400 + 300);
  });

  it('rejects a strict flag that is not true or false, pinning to an unknown account, and session names that are not plain names', () => {
    const f = fixture(join(tmp.dir, 'reject'));
    expect(codeOf(() => accounts.pin(f.profile, f.env, { session: 's1', account: 'a', strict: 'yes', now: T0 }))).toBe('bad_argument');
    expect(codeOf(() => accounts.pin(f.profile, f.env, { session: 's1', account: 'zz', now: T0 }))).toBe('bad_argument');
    for (const bad of ['../x', '__proto__', '.', '', 'a/b']) {
      expect(codeOf(() => accounts.markSuccess(f.profile, f.env, { session: bad, account: 'a', now: T0 })), bad).toBe('bad_argument');
    }
  });

  it('shows a pin written by another process to the next select, without a restart', async () => {
    const f = fixture(join(tmp.dir, 'cross-pin'));
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 }).account).toBe('a');
    const run = await runChild(f.dir, `const p = require(LIB + '/profile.cjs'); const acc = require(LIB + '/accounts.cjs');
acc.pin(p.loadProfile(process.env).profile, process.env, { session: 's1', account: 'b', now: ${T0} });`, f.env);
    expect(run.code, run.stderr).toBe(0);
    expect(accounts.select(f.profile, f.env, { session: 's1', now: T0 })).toEqual({ ok: true, account: 'b', reason: 'pinned' });
  }, 20_000);

  it('serializes two processes making 50 changes each: 100 of 100 sessions are kept', async () => {
    const f = fixture(join(tmp.dir, 'parallel'));
    const body = (tag) => `const p = require(LIB + '/profile.cjs'); const acc = require(LIB + '/accounts.cjs');
const profile = p.loadProfile(process.env).profile;
for (let i = 0; i < 50; i += 1) acc.markSuccess(profile, process.env, { session: '${tag}-' + i, account: 'a', now: ${T0} });`;
    const runs = await Promise.all([runChild(f.dir, body('x'), f.env), runChild(f.dir, body('y'), f.env)]);
    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    const sessions = readState(f.dir).sessions;
    expect(Object.keys(sessions)).toHaveLength(100);
    expect(Object.values(sessions).every((s) => s.account === 'a')).toBe(true);
  }, 30_000);

  it('takes over a lock left by a dead process, then releases its own lock', () => {
    const f = fixture(join(tmp.dir, 'stale-lock'));
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    mkdirSync(pathsOf(f.dir).accounts, { recursive: true });
    writeFileSync(join(pathsOf(f.dir).accounts, '.lock'), JSON.stringify({ pid: dead, ts: Date.now(), token: 'stale' }));
    expect(accounts.withAccountsLock(pathsOf(f.dir).accounts, () => ({ value: 'ok' }))).toEqual({ value: 'ok' });
    expect(existsSync(join(pathsOf(f.dir).accounts, '.lock'))).toBe(false);
  });

  it('lease records the owner, pid and account, and a later write drops a lease whose pid is gone', () => {
    const f = fixture(join(tmp.dir, 'lease'));
    expect(accounts.lease(f.profile, f.env, { owner: 'w1', pid: process.pid, now: T0 })).toEqual({ ok: true, account: 'a' });
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    accounts.lease(f.profile, f.env, { owner: 'w2', pid: dead, now: T0 });
    accounts.markSuccess(f.profile, f.env, { session: 'x', account: 'b', now: T0 });
    expect(Object.keys(readState(f.dir).leases)).toEqual(['w1']);
    expect(accounts.releaseLease(f.profile, f.env, { owner: 'w1', now: T0 })).toEqual({ released: true });
    expect(accounts.releaseLease(f.profile, f.env, { owner: 'w1', now: T0 })).toEqual({ released: false });
  });

  it('unpin removes the soft pin, and clearBench puts an account back in the pool', () => {
    const f = fixture(join(tmp.dir, 'unpin-clear'));
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'a', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's2', now: T0 }).account).toBe('b');
    accounts.clearBench(f.profile, f.env, { account: 'a', now: T0 });
    expect(accounts.select(f.profile, f.env, { session: 's3', now: T0 }).account).toBe('a');
    accounts.pin(f.profile, f.env, { session: 's4', account: 'b', now: T0 });
    accounts.unpin(f.profile, f.env, { session: 's4', now: T0 });
    expect(readState(f.dir).sessions.s4.pin).toBeUndefined();
  });

  it('status and the state files carry account ids and reasons, never labels or key references', () => {
    const f = fixture(join(tmp.dir, 'no-secrets'));
    accounts.markSuccess(f.profile, f.env, { session: 's1', account: 'a', usedPercent: 12, now: T0 });
    accounts.markFailure(f.profile, f.env, { session: 's1', account: 'a', reason: 'quota', resetAt: T0 + HOUR, now: T0 });
    accounts.lease(f.profile, f.env, { owner: 'w1', pid: process.pid, now: T0 });
    const text = [JSON.stringify(accounts.status(f.profile, f.env, { now: T0 })), readFileSync(pathsOf(f.dir).state, 'utf8'), readFileSync(pathsOf(f.dir).journal, 'utf8')].join('\n');
    expect(text).not.toMatch(/label-|KEY_A|fake\.key/);
  });
});
