'use strict';
// Account pool core: the state of the provider accounts of a profile and the rules that pick an account for a session.
// The state lives in <stateDir>/accounts/ (directory mode 0700):
//   state.json        session -> account and soft pin, benches per account and per model, last usage, throttle and 403
//                     counters, worker leases
//   journal.jsonl     one row per change of a session's account, of a pin, of a bench or of a lease; rotated at journalMaxBytes
//   agents/<session>/ per-agent files of a session, removed with the session
// Every change runs under the slot lock (underSlotLock, slots.cjs): the state is reread under the lock, changed, and written
// atomically (temporary file, then rename). An operation that leaves the state as it was writes nothing. Reads reuse the
// parsed state while state.json keeps its inode, size and mtime, so a change made by another process is seen by the next call.
// Only ids, reasons and times are stored: never a label, a key, a key path or a token.
// Times are epoch milliseconds. Every function takes `now` (default Date.now()).
const { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { accountsOf, statePath } = require('./profile.cjs');
const { POLL_MS, underSlotLock } = require('./slots.cjs');

const STATE_FILE = 'state.json';
const JOURNAL_FILE = 'journal.jsonl';
const LOCK_WAIT_MS = 10_000;
const DAY_MS = 86_400_000;
// lastSeen is refreshed at most once a day; the refresh is the only write an otherwise unchanged session causes.
const SESSION_TOUCH_MS = DAY_MS;
// A state file written this recently is reread on every call: two writes of one size inside one clock tick can share a key.
const RECENT_WRITE_MS = 2000;
const SESSION_RE = /^(?!\.{1,2}$)(?!__proto__$)[A-Za-z0-9_.-]{1,128}$/;
const REASON_RE = /^[a-z_]{1,32}$/;

class AccountsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AccountsError';
    this.code = code; // 'bad_argument' | 'locked' | 'state'
  }
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const plainOr = (v) => (isPlain(v) ? v : {});
const own = (object, key) => (object && Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);

function emptyState() {
  return { version: 1, sessions: {}, bench: { accounts: {}, models: {} }, usage: {}, counters: {}, leases: {} };
}

function normalize(raw) {
  const s = plainOr(raw);
  const bench = plainOr(s.bench);
  return {
    version: 1,
    sessions: plainOr(s.sessions),
    bench: { accounts: plainOr(bench.accounts), models: plainOr(bench.models) },
    usage: plainOr(s.usage),
    counters: plainOr(s.counters),
    leases: plainOr(s.leases),
  };
}

const cache = new Map(); // state directory -> { key, state }

function readState(dir) {
  const file = join(dir, STATE_FILE);
  let st;
  try {
    st = statSync(file, { bigint: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyState();
    throw error;
  }
  const key = `${st.ino}:${st.size}:${st.mtimeNs}`;
  const recent = Date.now() - Number(st.mtimeNs / 1000000n) < RECENT_WRITE_MS;
  const hit = cache.get(dir);
  if (hit && hit.key === key && !recent) return hit.state;
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new AccountsError('state', 'the accounts state file is not valid JSON; move it aside to reset the pool');
  }
  const state = normalize(raw);
  cache.set(dir, { key, state });
  return state;
}

function writeState(dir, state) {
  const file = join(dir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function appendJournal(dir, rows, maxBytes) {
  if (rows.length === 0) return;
  const file = join(dir, JOURNAL_FILE);
  const data = rows.map((row) => `${JSON.stringify(row)}\n`).join('');
  const bytes = Buffer.byteLength(data);
  let size = 0;
  try {
    size = statSync(file).size;
  } catch { /* new file */ }
  if (size > 0 && size + bytes > maxBytes) renameSync(file, `${file}.1`);
  appendFileSync(file, data, { mode: 0o600 });
}

// Runs fn under the lock of the state directory. The lock is the slot lock: a token owner, a takeover of a dead owner,
// release by the owner only. fn must return a value other than undefined (undefined means the lock was not taken).
function withAccountsLock(dir, fn) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const taken = underSlotLock(dir, () => ({ value: fn() }));
    if (taken !== undefined) return taken.value;
    if (Date.now() >= deadline) throw new AccountsError('locked', 'the accounts state is locked by another process');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS);
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

const accountsDir = (profile, env) => statePath(profile, env, 'accounts');

function poolOf(profile) {
  return { sessionTtlMs: profile.accountPool.sessionTtlDays * DAY_MS, journalMaxBytes: profile.accountPool.journalMaxBytes };
}

function checkName(value, what) {
  if (typeof value !== 'string' || !SESSION_RE.test(value)) {
    throw new AccountsError('bad_argument', `${what} must be a plain name of 1 to 128 letters, digits, _, . or -`);
  }
  return value;
}

function checkAccount(profile, id) {
  if (!accountsOf(profile).some((entry) => entry.id === id)) throw new AccountsError('bad_argument', 'unknown account id');
  return id;
}

function checkModel(model) {
  if (model !== null && (typeof model !== 'string' || model.length === 0 || model.length > 128 || model === '__proto__')) {
    throw new AccountsError('bad_argument', 'model must be a non-empty name of up to 128 characters');
  }
  return model;
}

function checkNow(now) {
  if (!Number.isFinite(now)) throw new AccountsError('bad_argument', 'now must be a time in milliseconds');
  return now;
}

const journalRow = (at, fields) => ({
  t: new Date(at).toISOString(),
  session: null,
  from: null,
  to: null,
  model: null,
  reason: null,
  reset: null,
  source: null,
  ...fields,
});

// Accounts in the order of selection: priority (lower first), then list order.
function accountOrder(profile) {
  return accountsOf(profile)
    .map((entry, index) => ({ id: entry.id, index, priority: entry.priority ?? Infinity }))
    .sort((x, y) => (x.priority === y.priority ? x.index - y.index : x.priority < y.priority ? -1 : 1))
    .map((entry) => entry.id);
}

// The bench that blocks an account for a model: the one that lasts longest of the account bench and the model bench.
function blockOf(state, id, model, now) {
  const found = [own(state.bench.accounts, id), model === null ? undefined : own(own(state.bench.models, id), model)]
    .filter((entry) => entry && entry.until > now);
  return found.length === 0 ? null : found.reduce((a, b) => (b.until > a.until ? b : a));
}

function nearestReset(profile, state, model, now) {
  let nearest = null;
  for (const id of accountOrder(profile)) {
    const block = blockOf(state, id, model, now);
    if (block && (nearest === null || block.until < nearest)) nearest = block.until;
  }
  return nearest;
}

// The account a session should use now. A soft pin keeps the pinned account while it is free; when it is benched the
// session moves on (reason pinned_benched) and returns to the pin after the reset. Without a pin the session keeps its
// account while it is free (sticky); a session with no account, or with a benched one, takes the first free account.
function choose(profile, state, { session, model, now }) {
  const order = accountOrder(profile);
  const entry = own(state.sessions, session);
  const current = entry?.account ?? null;
  const pinned = entry?.pin?.account ?? null;
  const free = (id) => blockOf(state, id, model, now) === null;
  const firstFree = (skip) => order.find((id) => id !== skip && free(id)) ?? null;
  let account;
  let reason;
  if (pinned !== null) {
    if (free(pinned)) {
      account = pinned;
      reason = 'pinned';
    } else {
      account = current !== null && current !== pinned && free(current) ? current : firstFree(pinned);
      reason = 'pinned_benched';
    }
  } else if (current !== null && free(current)) {
    account = current;
    reason = 'sticky';
  } else {
    account = firstFree(current);
    reason = current === null ? 'first' : 'benched';
  }
  if (account !== null) return { account, reason };
  return { account: null, resetAt: nearestReset(profile, state, model, now) };
}

function ensureSession(state, session, at) {
  let entry = own(state.sessions, session);
  if (!entry) {
    entry = { account: null, lastSeen: at };
    state.sessions[session] = entry;
  }
  return entry;
}

function touch(entry, at) {
  if (at - entry.lastSeen >= SESSION_TOUCH_MS) entry.lastSeen = at;
}

function counterOf(state, id) {
  let counter = own(state.counters, id);
  if (!counter) {
    counter = { throttle: 0, forbidden: 0 };
    state.counters[id] = counter;
  }
  return counter;
}

// Drops what the write no longer needs: sessions with no request for the TTL, expired benches, leases of dead processes.
function prune(state, at, ttlMs) {
  const gone = [];
  for (const [session, entry] of Object.entries(state.sessions)) {
    if (at - entry.lastSeen > ttlMs) {
      delete state.sessions[session];
      gone.push(session);
    }
  }
  for (const [id, entry] of Object.entries(state.bench.accounts)) {
    if (!(entry.until > at)) delete state.bench.accounts[id];
  }
  for (const [id, models] of Object.entries(state.bench.models)) {
    for (const [model, entry] of Object.entries(models)) {
      if (!(entry.until > at)) delete models[model];
    }
    if (Object.keys(models).length === 0) delete state.bench.models[id];
  }
  for (const [owner, lease] of Object.entries(state.leases)) {
    if (!pidAlive(lease.pid)) delete state.leases[owner];
  }
  return gone;
}

// One operation. `apply(draft, at)` changes a copy of the state and returns { result, rows }. The state is read without
// the lock first; only an operation that changes it takes the lock, applies again to the state read under the lock,
// prunes, writes and journals. An operation whose change is empty returns its result and writes nothing.
function transact(profile, env, at, apply) {
  const dir = accountsDir(profile, env);
  const attempt = (state) => {
    const draft = structuredClone(state);
    const out = apply(draft, at);
    return { draft, out, changed: JSON.stringify(draft) !== JSON.stringify(state) };
  };
  const first = attempt(readState(dir));
  if (!first.changed) return first.out.result;
  return withAccountsLock(dir, () => {
    const current = attempt(readState(dir));
    if (!current.changed) return current.out.result;
    const pool = poolOf(profile);
    const gone = prune(current.draft, at, pool.sessionTtlMs);
    writeState(dir, current.draft);
    for (const session of gone) rmSync(join(dir, 'agents', session), { recursive: true, force: true });
    appendJournal(dir, current.out.rows, pool.journalMaxBytes);
    return current.out.result;
  });
}

// The account for a session. { ok: true, account, reason } or { ok: false, reason: 'exhausted', resetAt }.
function select(profile, env, { session, model = null, now = Date.now() } = {}) {
  checkName(session, 'session');
  checkModel(model);
  checkNow(now);
  return transact(profile, env, now, (state, at) => {
    const pick = choose(profile, state, { session, model, now: at });
    if (pick.account === null) return { result: { ok: false, reason: 'exhausted', resetAt: pick.resetAt }, rows: [] };
    const entry = ensureSession(state, session, at);
    const rows = [];
    if (entry.account !== pick.account) {
      rows.push(journalRow(at, { session, from: entry.account, to: pick.account, model, reason: pick.reason, source: 'select' }));
      entry.account = pick.account;
    }
    touch(entry, at);
    return { result: { ok: true, account: pick.account, reason: pick.reason }, rows };
  });
}

// Benches an account (or one of its models) until resetAt. A repeat with the same reason and reset writes nothing.
// throttle and forbidden also count up, until a success clears the counters.
function markFailure(profile, env, { session, account, model = null, reason, resetAt, now = Date.now() } = {}) {
  checkName(session, 'session');
  checkAccount(profile, account);
  checkModel(model);
  checkNow(now);
  if (typeof reason !== 'string' || !REASON_RE.test(reason)) throw new AccountsError('bad_argument', 'reason must be a lowercase word');
  if (!Number.isFinite(resetAt) || resetAt <= now) throw new AccountsError('bad_argument', 'resetAt must be a time after now');
  transact(profile, env, now, (state, at) => {
    const rows = [];
    const bench = { until: resetAt, reason, reset: resetAt };
    const same = (entry) => entry !== undefined && entry.reason === reason && entry.reset === resetAt && entry.until === resetAt;
    if (model === null) {
      if (!same(own(state.bench.accounts, account))) {
        state.bench.accounts[account] = bench;
        rows.push(journalRow(at, { session, from: account, to: null, reason, reset: resetAt, source: 'markFailure' }));
      }
    } else {
      if (!own(state.bench.models, account)) state.bench.models[account] = {};
      if (!same(own(state.bench.models[account], model))) {
        state.bench.models[account][model] = bench;
        rows.push(journalRow(at, { session, from: account, to: null, model, reason, reset: resetAt, source: 'markFailure' }));
      }
    }
    if (reason === 'throttle' || reason === 'forbidden') counterOf(state, account)[reason] += 1;
    return { result: null, rows };
  });
}

// A request of a session succeeded. The session gets its first account, the counters are cleared, and usage is kept
// when it moved by at least one point.
function markSuccess(profile, env, { session, account, usedPercent, now = Date.now() } = {}) {
  checkName(session, 'session');
  checkAccount(profile, account);
  checkNow(now);
  if (usedPercent !== undefined && !(Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100)) {
    throw new AccountsError('bad_argument', 'usedPercent must be a number from 0 to 100');
  }
  transact(profile, env, now, (state, at) => {
    const rows = [];
    const entry = ensureSession(state, session, at);
    if (entry.account === null) {
      entry.account = account;
      rows.push(journalRow(at, { session, from: null, to: account, reason: 'first', source: 'markSuccess' }));
    }
    touch(entry, at);
    const counter = own(state.counters, account);
    if (counter && (counter.throttle > 0 || counter.forbidden > 0)) {
      counter.throttle = 0;
      counter.forbidden = 0;
    }
    if (usedPercent !== undefined) {
      const previous = own(state.usage, account);
      if (!previous || Math.abs(previous.percent - usedPercent) >= 1) state.usage[account] = { percent: usedPercent, at };
    }
    return { result: null, rows };
  });
}

// The state of the pool for the status command: benches still in force, usage, counters, leases per account, and the pins.
// Ids and reasons only.
function status(profile, env, { now = Date.now() } = {}) {
  checkNow(now);
  const state = readState(accountsDir(profile, env));
  const accounts = accountOrder(profile).map((id) => {
    const benched = [];
    const accountBench = own(state.bench.accounts, id);
    if (accountBench && accountBench.until > now) benched.push({ model: null, reason: accountBench.reason, reset: accountBench.reset });
    for (const [model, entry] of Object.entries(own(state.bench.models, id) ?? {})) {
      if (entry.until > now) benched.push({ model, reason: entry.reason, reset: entry.reset });
    }
    const usage = own(state.usage, id);
    const counter = own(state.counters, id);
    return {
      id,
      benched,
      usedPercent: usage ? usage.percent : null,
      usedAt: usage ? usage.at : null,
      throttle: counter ? counter.throttle : 0,
      forbidden: counter ? counter.forbidden : 0,
      leases: Object.values(state.leases).filter((lease) => lease.account === id).length,
    };
  });
  const pins = Object.entries(state.sessions)
    .filter(([, entry]) => entry.pin)
    .map(([session, entry]) => ({ session, account: entry.pin.account }));
  return { accounts, pins, sessions: Object.keys(state.sessions).length };
}

// Pins a session to an account. Only the soft pin exists here: strict pinning comes later and is refused.
function pin(profile, env, { session, account, strict = false, now = Date.now() } = {}) {
  checkName(session, 'session');
  checkAccount(profile, account);
  checkNow(now);
  if (strict === true) throw new AccountsError('bad_argument', 'strict pinning is not available yet; pin with strict false');
  if (strict !== false) throw new AccountsError('bad_argument', 'strict must be false');
  transact(profile, env, now, (state, at) => {
    const entry = ensureSession(state, session, at);
    const previous = entry.pin ? entry.pin.account : null;
    if (previous === account) return { result: null, rows: [] };
    entry.pin = { account, strict: false };
    return { result: null, rows: [journalRow(at, { session, from: previous, to: account, reason: 'pin', source: 'pin' })] };
  });
}

// Removes the pin of a session. The journal row's from and to are the pinned account before and after (null after).
function unpin(profile, env, { session, now = Date.now() } = {}) {
  checkName(session, 'session');
  checkNow(now);
  transact(profile, env, now, (state, at) => {
    const entry = own(state.sessions, session);
    if (!entry || !entry.pin) return { result: null, rows: [] };
    const previous = entry.pin.account;
    delete entry.pin;
    return { result: null, rows: [journalRow(at, { session, from: previous, to: null, reason: 'unpin', source: 'unpin' })] };
  });
}

// Clears benches: of one account (its account bench and every model bench), of one model of one account, or of all
// accounts when no account is given. Each cleared bench is a journal row with the account in `to`.
function clearBench(profile, env, { account = null, model = null, now = Date.now() } = {}) {
  if (account !== null) checkAccount(profile, account);
  checkModel(model);
  checkNow(now);
  transact(profile, env, now, (state, at) => {
    const rows = [];
    const cleared = (id, name, entry) => journalRow(at, { to: id, model: name, reason: 'bench_cleared', reset: entry.reset, source: 'clearBench' });
    const ids = account !== null
      ? [account]
      : [...new Set([...Object.keys(state.bench.accounts), ...Object.keys(state.bench.models)])];
    for (const id of ids) {
      const accountBench = own(state.bench.accounts, id);
      if (accountBench && model === null) {
        delete state.bench.accounts[id];
        rows.push(cleared(id, null, accountBench));
      }
      const models = own(state.bench.models, id);
      if (models) {
        for (const name of Object.keys(models)) {
          if (model === null || name === model) {
            rows.push(cleared(id, name, models[name]));
            delete models[name];
          }
        }
        if (Object.keys(models).length === 0) delete state.bench.models[id];
      }
    }
    return { result: null, rows };
  });
}

// Takes an account for a worker: the first account in order that is free for the model, recorded as the lease of the
// worker's pid. A lease whose pid is gone is dropped at the next write.
function lease(profile, env, { owner, pid, model = null, now = Date.now() } = {}) {
  checkName(owner, 'owner');
  checkModel(model);
  checkNow(now);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new AccountsError('bad_argument', 'pid must be a positive whole number');
  return transact(profile, env, now, (state, at) => {
    const target = accountOrder(profile).find((id) => blockOf(state, id, model, at) === null);
    if (target === undefined) return { result: { ok: false, reason: 'exhausted', resetAt: nearestReset(profile, state, model, at) }, rows: [] };
    const current = own(state.leases, owner);
    if (current && current.account === target && current.pid === pid) return { result: { ok: true, account: target }, rows: [] };
    state.leases[owner] = { account: target, pid, startedAt: at };
    return {
      result: { ok: true, account: target },
      rows: [journalRow(at, { session: owner, from: current ? current.account : null, to: target, reason: 'lease', source: 'lease' })],
    };
  });
}

function releaseLease(profile, env, { owner, now = Date.now() } = {}) {
  checkName(owner, 'owner');
  checkNow(now);
  return transact(profile, env, now, (state, at) => {
    const current = own(state.leases, owner);
    if (!current) return { result: { released: false }, rows: [] };
    delete state.leases[owner];
    return { result: { released: true }, rows: [journalRow(at, { session: owner, from: current.account, to: null, reason: 'release', source: 'releaseLease' })] };
  });
}

module.exports = {
  AccountsError,
  select,
  markFailure,
  markSuccess,
  status,
  pin,
  unpin,
  clearBench,
  lease,
  releaseLease,
  withAccountsLock,
};
