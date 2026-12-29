'use strict';
// Account pool core: the state of the provider accounts of a profile and the rules that pick an account for a session.
// The state lives in <stateDir>/accounts/ (directory mode 0700):
//   state.json        session -> account, own pin (soft or strict) and away flag, a global pin, benches per account and per
//                     model, benchedUntil per account (the end of its last account bench), usage per account (percent and
//                     reset, from the answer headers), throttle and 403 counters, worker leases
//   journal.jsonl     one row per change of a session's account, of a pin, of a bench or of a lease, and one row per session
//                     whose request went to the fallback profile; rotated at journalMaxBytes
//   failures.jsonl    one row per StopFailure of an account session (scripts/accounts-notice.mjs); rotated at 1 MB; status lists the last failures
//   agents/<session>/<agent>.json  role of a subagent, written by its start hook (agent-role.cjs), removed with the session
//   last-quota/<id>.json  status, headers and body of the last quota answer of an account (mode 0600), for the local answer
//                     that a pool with no free account gives to its clients
// Every change runs under the slot lock (underSlotLock, slots.cjs): the state is reread under the lock, changed, and written
// atomically (temporary file, then rename). An operation that leaves the state as it was writes nothing. Reads reuse the
// parsed state while state.json keeps its inode, size and mtime, so a change made by another process is seen by the next call.
// Only ids, reasons and times are stored: never a label, a key, a key path or a token.
// Times are epoch milliseconds. Every function takes `now` (default Date.now()).
const { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { accountsOf, statePath } = require('./profile.cjs');
const { readAgentRole } = require('./agent-role.cjs');
const { POLL_MS, underSlotLock } = require('./slots.cjs');
const { ACCOUNT_REASONS } = require('./vocab.cjs');

const STATE_FILE = 'state.json';
const JOURNAL_FILE = 'journal.jsonl';
const FAILURES_FILE = 'failures.jsonl';
// failures.jsonl is rotated (its newest half kept) when a row would pass this size; status shows this many failures per account.
const FAILURES_MAX_BYTES = 1024 * 1024;
const FAILURES_SHOWN = 3;
const LOCK_WAIT_MS = 10_000;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
// Throttle benches of an account step through these lengths; a success of the account starts the ladder again.
const THROTTLE_BENCH_MS = [30_000, 2 * MINUTE_MS, 5 * MINUTE_MS];
const FORBIDDEN_AFTER = 3;
const FORBIDDEN_BENCH_MS = 10 * MINUTE_MS;
// Per-account counters in a row; a success of the account clears them all.
const COUNTER_FIELDS = ['throttle', 'forbidden', 'bodyPattern', 'throttleBenches'];
// lastSeen is refreshed at most once a day; the refresh is the only write an otherwise unchanged session causes.
const SESSION_TOUCH_MS = DAY_MS;
// A state file written this recently is reread on every call: two writes of one size inside one clock tick can share a key.
const RECENT_WRITE_MS = 2000;
// Usage of an account that the answers do not tell: ranked as this, never as full.
const UNKNOWN_USED_PERCENT = 50;
// The answer headers that carry the usage of an account: the used percent and the reset (epoch seconds). A name stays null
// until a recording of real answers from the owner's probe (scripts/provider/probe-foreign-token.sh) shows that the answers
// carry it; a null name gives no usage.
const USAGE_HEADERS = Object.freeze({ percent: null, resetAt: null });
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
  return { version: 1, sessions: {}, globalPin: null, bench: { accounts: {}, models: {} }, benchedUntil: {}, usage: {}, counters: {}, leases: {} };
}

function normalize(raw) {
  const s = plainOr(raw);
  const bench = plainOr(s.bench);
  return {
    version: 1,
    sessions: plainOr(s.sessions),
    globalPin: isPlain(s.globalPin) ? s.globalPin : null,
    bench: { accounts: plainOr(bench.accounts), models: plainOr(bench.models) },
    benchedUntil: plainOr(s.benchedUntil),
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

// Appends one StopFailure row to failures.jsonl (scripts/accounts-notice.mjs, under the accounts lock). When the row would pass FAILURES_MAX_BYTES, the
// newest half of the rows is kept first, so the file stays near that size.
function appendFailure(dir, row, maxBytes = FAILURES_MAX_BYTES) {
  const file = join(dir, FAILURES_FILE);
  const line = `${JSON.stringify(row)}\n`;
  let size = 0;
  try {
    size = statSync(file).size;
  } catch { /* no failure yet */ }
  if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
    const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, rows.slice(Math.floor(rows.length / 2)).map((kept) => `${kept}\n`).join(''), { mode: 0o600 });
    renameSync(tmp, file);
  }
  appendFileSync(file, line, { mode: 0o600 });
}

// The last failures of each account, for status: a failure row names its session, and the account of a failure is the account the session has in the
// state now (a failure of a session the state no longer holds is not attributed). Newest first, FAILURES_SHOWN per account, the accounts in profile order.
function recentFailures(dir, state, order) {
  let text;
  try {
    text = readFileSync(join(dir, FAILURES_FILE), 'utf8');
  } catch {
    return [];
  }
  const byAccount = new Map(order.map((id) => [id, []]));
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // a partly written line
    }
    const entry = isPlain(row) && typeof row.session_id === 'string' ? own(state.sessions, row.session_id) : undefined;
    const account = entry && typeof entry.account === 'string' ? entry.account : null;
    if (account === null || !byAccount.has(account)) continue;
    byAccount.get(account).push({ account, t: String(row.t), error: String(row.error), session: row.session_id });
  }
  return [...byAccount.values()].flatMap((rows) => rows.slice(-FAILURES_SHOWN).reverse());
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
  return {
    sessionTtlMs: profile.accountPool.sessionTtlDays * DAY_MS,
    journalMaxBytes: profile.accountPool.journalMaxBytes,
    throttleBenchAfter: profile.accountPool.throttleBenchAfter,
  };
}

function checkName(value, what) {
  if (typeof value !== 'string' || !SESSION_RE.test(value)) {
    throw new AccountsError('bad_argument', `${what} must be a plain name of 1 to 128 letters, digits, _, . or -`);
  }
  return value;
}

// A session name from a client header: the name itself when it is a valid session name, null otherwise (no stickiness).
function sessionName(value) {
  return typeof value === 'string' && SESSION_RE.test(value) ? value : null;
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

// The benched account whose bench ends first: { account, until }, or null when no account is benched.
function nearestReset(profile, state, model, now, only = null) {
  let nearest = null;
  for (const id of accountOrder(profile)) {
    if (only !== null && !only.includes(id)) continue;
    const block = blockOf(state, id, model, now);
    if (block && (nearest === null || block.until < nearest.until)) nearest = { account: id, until: block.until };
  }
  return nearest;
}

const compare = (a, b) => (a === b ? 0 : a < b ? -1 : 1);

// The free accounts of `order` (the pool's accounts, or a role's), in the order a new choice takes them, without `skip`. The
// preference list comes first: priority, and an account over its own maxUsedPercent goes behind the others. Then the ranking
// mode: balanced takes the lowest usage, earliest-reset takes the earliest reset and then the lowest usage. Then the account
// whose last bench ended first, then the list order. Accounts that never had a bench come after the ones that did.
function rankFree(profile, state, { order, model, now, skip, avoid }) {
  const entries = new Map(accountsOf(profile).map((entry) => [entry.id, entry]));
  const byReset = profile.accountPool.ranking === 'earliest-reset';
  const rows = order
    .filter((id) => id !== skip && !avoid.includes(id) && blockOf(state, id, model, now) === null)
    .map((id, index) => {
      const entry = entries.get(id);
      // A stored reading whose reset has passed says nothing about the account now (it is refreshed only by a request of the account): unknown.
      const stored = own(state.usage, id);
      const usage = stored && !(stored.resetAt !== null && stored.resetAt !== undefined && stored.resetAt <= now) ? stored : null;
      const percent = usage && usage.percent !== null ? usage.percent : null;
      const over = percent !== null && entry.maxUsedPercent !== undefined && percent >= entry.maxUsedPercent;
      return {
        id,
        index,
        over: over ? 1 : 0,
        priority: entry.priority ?? Infinity,
        resetAt: usage && usage.resetAt !== null && usage.resetAt !== undefined ? usage.resetAt : Infinity,
        percent: percent ?? UNKNOWN_USED_PERCENT,
        benched: own(state.benchedUntil, id) ?? Infinity,
      };
    });
  rows.sort((x, y) =>
    compare(x.over, y.over) || compare(x.priority, y.priority) || (byReset ? compare(x.resetAt, y.resetAt) : 0)
    || compare(x.percent, y.percent) || compare(x.benched, y.benched) || compare(x.index, y.index));
  return rows.map((row) => row.id);
}

// The account a session should use now. The pin that applies is the session's own, else the global one. A soft pin keeps
// the pinned account while it is free; when it is benched the session moves on (reason pinned_benched), and it goes back
// to the pin after the reset (reason returned, when the session is away from its pin). A strict pin never moves: while its
// account is benched the choice is exhausted, with that account's reset and the flag strict on the result. Without a pin
// the session keeps its account while it is free (sticky); a session with no account, or with a benched one, takes the
// best ranked free account. Accounts in `avoid` count as not free for this choice only (the caller saw them fail without a bench).
// `only` limits the choice to the listed accounts (a role pick, which has no session and no pin).
function choose(profile, state, { session, model, now, avoid = [], only = null }) {
  const order = accountOrder(profile).filter((id) => only === null || only.includes(id));
  const entry = session === null ? undefined : own(state.sessions, session);
  const current = entry?.account ?? null;
  const holder = entry?.pin ?? state.globalPin ?? null;
  const pinned = holder ? holder.account : null;
  // An account that left the profile is never chosen, even when the session still points at it.
  const free = (id) => order.includes(id) && !avoid.includes(id) && blockOf(state, id, model, now) === null;
  const firstFree = (skip) => rankFree(profile, state, { order, model, now, skip, avoid })[0] ?? null;
  let account;
  let reason;
  if (pinned !== null) {
    if (free(pinned)) {
      account = pinned;
      reason = entry?.away === true ? 'returned' : 'pinned';
    } else if (holder.strict === true) {
      const block = blockOf(state, pinned, model, now);
      return { account: null, resetAt: block ? block.until : null, nearest: pinned, strict: true, holder };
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
  const nearest = nearestReset(profile, state, model, now, only);
  return { account: null, resetAt: nearest ? nearest.until : null, nearest: nearest ? nearest.account : null };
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
    counter = Object.fromEntries(COUNTER_FIELDS.map((field) => [field, 0]));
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
    return { draft, out, changed: out.rows.length > 0 || JSON.stringify(draft) !== JSON.stringify(state) };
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

const exhaustedOf = (pick) => ({ ok: false, reason: pick.strict ? 'pinned_exhausted' : 'exhausted', resetAt: pick.resetAt, account: pick.nearest });

// A strict pin with no free account writes one pinned_exhausted row per reset of its account: the repeats of the same reset
// find the mark on the pin and write nothing, so 13 parallel requests leave one row.
function strictExhaustion(at, { session, model, pick }) {
  // No reset means no bench: the pin's account was only avoided after an infra failure, so there is nothing to journal.
  if (pick.strict !== true || pick.resetAt === null || pick.holder.exhausted === pick.resetAt) return [];
  pick.holder.exhausted = pick.resetAt;
  return [journalRow(at, { session, from: pick.nearest, to: null, model, reason: 'pinned_exhausted', reset: pick.resetAt, source: 'select' })];
}

// The account of a role pick: the first free account that declares the role. Nothing is written. A session with a pin of its
// own, or a global pin, keeps the pin for its subagents too, so there the answer is { ok: false, reason: 'pinned' }.
function pickByRole(profile, env, { session, model, skip, now, role }) {
  if (typeof role !== 'string' || role === '') throw new AccountsError('bad_argument', 'role must be a non-empty name');
  const state = readState(accountsDir(profile, env));
  const entry = session === null ? undefined : own(state.sessions, session);
  if ((entry?.pin ?? state.globalPin ?? null) !== null) return { ok: false, reason: 'pinned' };
  const only = accountsOf(profile).filter((account) => Array.isArray(account.roles) && account.roles.includes(role)).map((account) => account.id);
  const pick = choose(profile, state, { session: null, model, now, avoid: skip, only });
  return pick.account === null ? exhaustedOf(pick) : { ok: true, account: pick.account, reason: pick.reason };
}

// The account for a session. { ok: true, account, reason } or { ok: false, reason: 'exhausted', resetAt, account } where
// account is the one whose bench ends first; a strict pin gives reason pinned_exhausted and its own account. A null session
// asks for the first free account and writes no session entry. `avoid` lists accounts that the caller has just seen fail
// without a bench; they are skipped for this choice only.
// A role pick (`role` set) takes the first free account that declares the role (accounts[].roles) and writes nothing. A
// pinned session (its own pin, or the global one) is not role-picked: the answer is { ok: false, reason: 'pinned' } and the
// caller picks for the session instead. ok: false otherwise means no account of the role is free.
function select(profile, env, { session = null, model = null, avoid = [], now = Date.now(), role = null } = {}) {
  const name = session === null ? null : checkName(session, 'session');
  checkModel(model);
  checkNow(now);
  const skip = avoid.map((id) => checkAccount(profile, id));
  if (role !== null) return pickByRole(profile, env, { session: name, model, skip, now, role });
  return transact(profile, env, now, (state, at) => {
    const pick = choose(profile, state, { session: name, model, now: at, avoid: skip });
    if (pick.account === null) {
      // The session was asked for, so it is kept by the prune of this write.
      const asked = name === null ? undefined : own(state.sessions, name);
      if (asked) touch(asked, at);
      return { result: exhaustedOf(pick), rows: strictExhaustion(at, { session: name, model, pick }) };
    }
    if (name === null) return { result: { ok: true, account: pick.account, reason: pick.reason }, rows: [] };
    const entry = ensureSession(state, name, at);
    const rows = [];
    if (entry.account !== pick.account) {
      rows.push(journalRow(at, { session: name, from: entry.account, to: pick.account, model, reason: pick.reason, source: 'select' }));
      entry.account = pick.account;
    }
    if (pick.reason === 'pinned_benched') entry.away = true;
    else delete entry.away;
    touch(entry, at);
    return { result: { ok: true, account: pick.account, reason: pick.reason }, rows };
  });
}

// The account a selection would give now, as select does, but nothing is written (a session keeps its account only when
// select writes it). Same result shape as select. `avoid` lists accounts to skip for this answer only.
function next(profile, env, { session = null, model = null, avoid = [], now = Date.now() } = {}) {
  const name = session === null ? null : checkName(session, 'session');
  checkModel(model);
  checkNow(now);
  const skip = avoid.map((id) => checkAccount(profile, id));
  const pick = choose(profile, readState(accountsDir(profile, env)), { session: name, model, now, avoid: skip });
  return pick.account === null ? exhaustedOf(pick) : { ok: true, account: pick.account, reason: pick.reason };
}

// Writes one bench of an account (or of one of its models) and returns its journal rows. While a bench with the same
// reason still stands, or a bench of the account that ends later does, nothing is written: the first reset holds until it ends.
function benchAccount(state, at, { session, account, model, reason, until, source }) {
  const holder = model === null ? own(state.bench.accounts, account) : own(own(state.bench.models, account), model);
  if (holder && holder.until > at && (holder.reason === reason || holder.until >= until)) return [];
  const bench = { until, reason, reset: until };
  if (model === null) {
    state.bench.accounts[account] = bench;
    state.benchedUntil[account] = until;
  } else {
    if (!own(state.bench.models, account)) state.bench.models[account] = {};
    state.bench.models[account][model] = bench;
  }
  return [journalRow(at, { session, from: account, to: null, model, reason, reset: until, source })];
}

// Benches an account (or one of its models) until resetAt, for a reason (a lowercase word).
function markFailure(profile, env, { session = null, account, model = null, reason, resetAt, now = Date.now() } = {}) {
  const name = session === null ? null : checkName(session, 'session');
  checkAccount(profile, account);
  checkModel(model);
  checkNow(now);
  if (typeof reason !== 'string' || !REASON_RE.test(reason)) throw new AccountsError('bad_argument', 'reason must be a lowercase word');
  if (!Number.isFinite(resetAt) || resetAt <= now) throw new AccountsError('bad_argument', 'resetAt must be a time after now');
  transact(profile, env, now, (state, at) => {
    const rows = benchAccount(state, at, { session: name, account, model, reason, until: resetAt, source: 'markFailure' });
    if (reason === 'body_pattern' && rows.length > 0) counterOf(state, account).bodyPattern += 1;
    return { result: null, rows };
  });
}

// One refusal of an account that the gateway answered by itself: throttle (a 429 without a quota text) or forbidden
// (a 403). Refusals count up in a row until the account is benched: throttleBenchAfter throttles (the ladder
// THROTTLE_BENCH_MS, reason throttle_limit) or FORBIDDEN_AFTER forbidden answers (FORBIDDEN_BENCH_MS, reason forbidden).
// A refusal while the account is already benched for that reason changes nothing. Returns { benched, until }.
function refuse(profile, env, { session = null, account, reason, now = Date.now() } = {}) {
  const name = session === null ? null : checkName(session, 'session');
  checkAccount(profile, account);
  checkNow(now);
  if (reason !== 'throttle' && reason !== 'forbidden') throw new AccountsError('bad_argument', 'refusal reason must be throttle or forbidden');
  const benchReason = reason === 'throttle' ? ACCOUNT_REASONS.THROTTLE_LIMIT : ACCOUNT_REASONS.FORBIDDEN;
  return transact(profile, env, now, (state, at) => {
    const active = blockOf(state, account, null, at);
    if (active && active.reason === benchReason) return { result: { benched: true, until: active.until }, rows: [] };
    const counter = counterOf(state, account);
    counter[reason] += 1;
    const limit = reason === 'throttle' ? poolOf(profile).throttleBenchAfter : FORBIDDEN_AFTER;
    if (counter[reason] < limit) return { result: { benched: false, until: null }, rows: [] };
    const step = Math.min(counter.throttleBenches, THROTTLE_BENCH_MS.length - 1);
    const until = at + (reason === 'throttle' ? THROTTLE_BENCH_MS[step] : FORBIDDEN_BENCH_MS);
    if (reason === 'throttle') counter.throttleBenches += 1;
    counter[reason] = 0;
    const rows = benchAccount(state, at, { session: name, account, model: null, reason: benchReason, until, source: 'refuse' });
    return { result: { benched: true, until }, rows };
  });
}

// A request of a session went to the fallback profile because no account of this pool was free: one journal row. The
// session keeps its account; the caller records only the first such request of a session.
function recordFallback(profile, env, { session = null, now = Date.now() } = {}) {
  const name = session === null ? null : checkName(session, 'session');
  checkNow(now);
  transact(profile, env, now, (state, at) => {
    const asked = name === null ? undefined : own(state.sessions, name);
    if (asked) touch(asked, at);
    return { result: null, rows: [journalRow(at, { session: name, reason: ACCOUNT_REASONS.FALLBACK_PROFILE, source: 'fallback' })] };
  });
}

// Body-pattern quota answers of an account since its last success (they lengthen the next quota bench).
function bodyPatternHits(profile, env, account) {
  checkAccount(profile, account);
  const counter = own(readState(accountsDir(profile, env)).counters, account);
  return counter ? counter.bodyPattern : 0;
}

const lastQuotaFile = (profile, env, account) => join(accountsDir(profile, env), 'last-quota', `${checkAccount(profile, account)}.json`);

// Keeps the last quota answer of an account: { status, headers: [name, value, ...], body, resetAt }. The file is 0600 and
// is replaced whole, so a reader never sees half of it.
function saveLastQuota(profile, env, account, record) {
  const file = lastQuotaFile(profile, env, account);
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, file);
}

// The last quota answer of an account, or null when there is none or it cannot be read.
function lastQuota(profile, env, account) {
  try {
    return JSON.parse(readFileSync(lastQuotaFile(profile, env, account), 'utf8'));
  } catch {
    return null;
  }
}

// The usage of an account read from the headers of one of its answers: { usedPercent, resetAt } (resetAt in milliseconds).
// A value that the table does not name, that the answer lacks or that is out of range is undefined.
function usageFromHeaders(headers, table = USAGE_HEADERS) {
  const number = (name) => {
    const raw = name && headers ? headers[name] : undefined;
    const text = typeof raw === 'string' ? raw.trim() : '';
    return /^\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
  };
  const percent = number(table.percent);
  const reset = number(table.resetAt);
  return {
    usedPercent: percent !== undefined && percent <= 100 ? percent : undefined,
    resetAt: reset === undefined ? undefined : reset * 1000,
  };
}

// A request of a session succeeded. The session gets its first account, the counters are cleared, and the usage of the
// account is kept when it moved by at least one point or its reset changed.
function markSuccess(profile, env, { session = null, account, usedPercent, resetAt, now = Date.now() } = {}) {
  const name = session === null ? null : checkName(session, 'session');
  checkAccount(profile, account);
  checkNow(now);
  if (usedPercent !== undefined && !(Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100)) {
    throw new AccountsError('bad_argument', 'usedPercent must be a number from 0 to 100');
  }
  if (resetAt !== undefined && !Number.isFinite(resetAt)) throw new AccountsError('bad_argument', 'resetAt must be a time in milliseconds');
  transact(profile, env, now, (state, at) => {
    const rows = [];
    if (name !== null) {
      const entry = ensureSession(state, name, at);
      if (entry.account === null) {
        entry.account = account;
        rows.push(journalRow(at, { session: name, from: null, to: account, reason: 'first', source: 'markSuccess' }));
      }
      touch(entry, at);
    }
    const counter = own(state.counters, account);
    if (counter) for (const field of COUNTER_FIELDS) counter[field] = 0;
    if (usedPercent !== undefined || resetAt !== undefined) {
      const previous = own(state.usage, account);
      const next = {
        percent: usedPercent ?? (previous ? previous.percent ?? null : null),
        resetAt: resetAt ?? (previous ? previous.resetAt ?? null : null),
        at,
      };
      const prevPercent = previous ? previous.percent ?? null : null;
      const prevReset = previous ? previous.resetAt ?? null : null;
      const moved = next.percent === null || prevPercent === null
        ? next.percent !== prevPercent
        : Math.abs(prevPercent - next.percent) >= 1;
      if (!previous || moved || prevReset !== next.resetAt) state.usage[account] = next;
    }
    return { result: null, rows };
  });
}

// Reasons that name no account: pins and leases are session and worker bookkeeping, a release is not an account's reason.
const NOT_ACCOUNT_REASONS = new Set(['pin', 'unpin', 'lease', 'release']);

// The last reason of each account, read from the journal, newest row first (the rotated file is the older one). A row names
// its account in `to`, and a bench row, which has no `to`, names it in `from`.
function lastReasons(dir) {
  const found = new Map();
  for (const name of [JOURNAL_FILE, `${JOURNAL_FILE}.1`]) {
    let text;
    try {
      text = readFileSync(join(dir, name), 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i]) continue;
      let row;
      try {
        row = JSON.parse(lines[i]);
      } catch {
        continue; // a partly written last line
      }
      if (!row || NOT_ACCOUNT_REASONS.has(row.reason)) continue;
      const id = row.to ?? row.from;
      if (typeof id === 'string' && !found.has(id)) found.set(id, row.reason);
    }
  }
  return found;
}

// The state of the pool for the status command: benches still in force, usage, counters, leases per account, and the pins.
// Ids and reasons only.
function status(profile, env, { now = Date.now() } = {}) {
  checkNow(now);
  const state = readState(accountsDir(profile, env));
  const last = lastReasons(accountsDir(profile, env));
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
      last: last.get(id) ?? null,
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
    .map(([session, entry]) => ({ session, account: entry.pin.account, strict: entry.pin.strict === true }));
  const globalPin = state.globalPin ? { account: state.globalPin.account, strict: state.globalPin.strict === true } : null;
  const failures = recentFailures(accountsDir(profile, env), state, accountOrder(profile));
  return { accounts, pins, globalPin, failures, sessions: Object.keys(state.sessions).length };
}

// Journal source of a change: the operation's name (markFailure, clearBench, ...), or 'session' when a session runs it.
const SOURCE_RE = /^[A-Za-z_]{1,32}$/;
function checkSource(source) {
  if (typeof source !== 'string' || !SOURCE_RE.test(source)) throw new AccountsError('bad_argument', 'source must be a word of letters and _');
  return source;
}

// Pins a session to an account, or every session without a pin of its own when session is null (the global pin). A soft
// pin (strict false) moves the session when its account is benched; a strict pin does not. Pinning again to the same
// account with the same strictness writes nothing.
function pin(profile, env, { session = null, account, strict = false, source = 'pin', now = Date.now() } = {}) {
  if (session !== null) checkName(session, 'session');
  checkAccount(profile, account);
  checkSource(source);
  checkNow(now);
  if (typeof strict !== 'boolean') throw new AccountsError('bad_argument', 'strict must be true or false');
  transact(profile, env, now, (state, at) => {
    const holder = session === null ? state : ensureSession(state, session, at);
    const key = session === null ? 'globalPin' : 'pin';
    const previous = holder[key] ?? null;
    if (previous !== null && previous.account === account && previous.strict === strict) return { result: null, rows: [] };
    if (session !== null) touch(holder, at);
    holder[key] = { account, strict };
    return { result: null, rows: [journalRow(at, { session, from: previous ? previous.account : null, to: account, reason: 'pin', source })] };
  });
}

// Removes the pin of a session, or the global pin when session is null. The journal row's from and to are the pinned account
// before and after (null after).
function unpin(profile, env, { session = null, source = 'unpin', now = Date.now() } = {}) {
  if (session !== null) checkName(session, 'session');
  checkSource(source);
  checkNow(now);
  transact(profile, env, now, (state, at) => {
    const holder = session === null ? state : own(state.sessions, session);
    const key = session === null ? 'globalPin' : 'pin';
    if (!holder || !holder[key]) return { result: null, rows: [] };
    const previous = holder[key].account;
    delete holder[key];
    if (session !== null) delete holder.away;
    return { result: null, rows: [journalRow(at, { session, from: previous, to: null, reason: 'unpin', source })] };
  });
}

// Whether the pin that applies to a session is strict: the session's own pin wins over the global pin, so a soft session pin
// is not strict even under a strict global pin. False when neither pin is set. Reads the state, writes nothing.
function isStrictPinned(profile, env, session = null) {
  const name = session === null ? null : checkName(session, 'session');
  const state = readState(accountsDir(profile, env));
  const entry = name === null ? undefined : own(state.sessions, name);
  const holder = entry?.pin ?? state.globalPin ?? null;
  return holder !== null && holder.strict === true;
}

// Clears benches: of one account (its account bench and every model bench), of one model of one account, or of all
// accounts when no account is given. Each cleared bench is a journal row with the account in `to`.
function clearBench(profile, env, { account = null, model = null, source = 'clearBench', now = Date.now() } = {}) {
  if (account !== null) checkAccount(profile, account);
  checkModel(model);
  checkSource(source);
  checkNow(now);
  transact(profile, env, now, (state, at) => {
    const rows = [];
    const cleared = (id, name, entry) => journalRow(at, { to: id, model: name, reason: 'bench_cleared', reset: entry.reset, source });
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

// Takes an account for a worker: among the accounts free for the model, the one with the fewest leases (the leases of other owners
// count), then the order of the pool. The lease is recorded under the worker's pid. A lease whose pid is gone is dropped before the
// choice, so it counts for nothing.
function lease(profile, env, { owner, pid, model = null, now = Date.now() } = {}) {
  checkName(owner, 'owner');
  checkModel(model);
  checkNow(now);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new AccountsError('bad_argument', 'pid must be a positive whole number');
  return transact(profile, env, now, (state, at) => {
    for (const [name, held] of Object.entries(state.leases)) {
      if (!pidAlive(held.pid)) delete state.leases[name];
    }
    const leasesOn = (id) => Object.entries(state.leases).filter(([name, held]) => name !== owner && held.account === id).length;
    const free = accountOrder(profile).filter((id) => blockOf(state, id, model, at) === null);
    if (free.length === 0) {
      const nearest = nearestReset(profile, state, model, at);
      return { result: { ok: false, reason: 'exhausted', resetAt: nearest ? nearest.until : null, account: nearest ? nearest.account : null }, rows: [] };
    }
    const target = free.reduce((best, id) => (leasesOn(id) < leasesOn(best) ? id : best));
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

// The role of a subagent of a session, from the file its start hook wrote; null when there is none.
function agentRole(profile, env, session, agent) {
  return readAgentRole(accountsDir(profile, env), session, agent);
}

module.exports = {
  AccountsError,
  appendFailure,
  sessionName,
  select,
  next,
  agentRole,
  markFailure,
  refuse,
  bodyPatternHits,
  saveLastQuota,
  lastQuota,
  markSuccess,
  usageFromHeaders,
  USAGE_HEADERS,
  status,
  pin,
  unpin,
  clearBench,
  recordFallback,
  isStrictPinned,
  lease,
  releaseLease,
  withAccountsLock,
};
