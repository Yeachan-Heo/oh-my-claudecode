/* global process */
// Secrets store (OMC_ENABLE_TOOLS=secrets): one JSON file, mode 0600, in a 0700 directory under OMC_HOME (default ~/.omc).
// Dependency-free, so the TypeScript CLI and tools and the hooks read the same rules. A value leaves this module only through
// redeemNonce (the `omc secret get` path) and the output masking (secret-mask.mjs); listings never carry it.
// Every change is a read-modify-write under a lock file (withLock), so two processes that write at once do not lose each other's update.

import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
export const KINDS = ['protected', 'env'];
// A 1Password item: the store keeps its reference and policy, never its value (the value is read by `op read` at execution).
export const POLICIES = ['auto', 'approve', 'deny'];
// Vault, item and field names may contain spaces (scripts/lib/onepassword.mjs has the same rule).
const OP_REFERENCE = /^op:\/\/[^\p{Cc}]+$/u;
const MAX_GRANT_TTL_HOURS = 720;
// A nonce lets one `omc secret get` read one value, once, within this window: the hook issues it before the person approves the
// command that holds it, so the window is ten minutes.
export const NONCE_TTL_MS = 10 * 60_000;
const MAX_VALUE_BYTES = 64 * 1024;
const MAX_REASON_CHARS = 500;
// The pending requests kept: the newest. An agent that asks for many names cannot grow the store, which every hook reads.
const MAX_REQUESTS = 32;
// The hosts one secret may be allowed: a request from the agent cannot grow the store with a long list of them.
const MAX_HOSTS = 32;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;

export class SecretError extends Error {}

/** The secrets directory: OMC_HOME (when set) or ~/.omc, then secrets/. */
export function secretsDir(env = process.env) {
  const root = env.OMC_HOME?.trim() || join(homedir(), '.omc');
  return join(root, 'secrets');
}

function storeFile(dir) {
  return join(dir, 'store.json');
}

function emptyStore() {
  return { version: 1, entries: [], requests: [], nonces: [] };
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function lockAgeMs(lock) {
  try {
    return Date.now() - statSync(lock).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Runs `action` while holding the lock file `lock`, an exclusive file created with O_EXCL. A lock older than LOCK_STALE_MS was left
 * by a process that died, and is taken over. A lock that stays busy for LOCK_TIMEOUT_MS is a SecretError that the caller reports.
 */
export function withLock(lock, action) {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const started = Date.now();
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (lockAgeMs(lock) > LOCK_STALE_MS) {
        rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) throw new SecretError('the secret store is busy: try again in a moment');
      sleepMs(10);
    }
  }
  try {
    return action();
  } finally {
    rmSync(lock, { force: true });
  }
}

function storeLock(dir) {
  return join(dir, 'store.lock');
}

/** Reads the store. A missing file is an empty store; a file that does not parse or has the wrong shape is an error. */
export function readStore(dir) {
  const file = storeFile(dir);
  if (!existsSync(file)) return emptyStore();
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new SecretError('secret store is not valid JSON');
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.entries) || !Array.isArray(data.requests) || !Array.isArray(data.nonces)) {
    throw new SecretError('secret store has an unexpected shape');
  }
  return data;
}

// Atomic write: a temporary file in the same directory, flushed, then renamed over store.json. The directory and the file are
// restricted to the owner whatever the umask says.
function writeStore(dir, data) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = storeFile(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

export function validateName(name) {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
    throw new SecretError('invalid secret name: use ^[A-Z][A-Z0-9_]{1,63}$, for example STRIPE_KEY');
  }
  return name;
}

function validateKind(kind) {
  if (!KINDS.includes(kind)) throw new SecretError(`invalid kind "${kind}": use protected or env`);
  return kind;
}

/** Lowercased, de-duplicated host names, at most MAX_HOSTS. A host is a bare name: no scheme, port or path. */
export function normalizeHosts(hosts) {
  const out = [];
  for (const raw of hosts ?? []) {
    const host = String(raw).trim().toLowerCase();
    if (!HOST_PATTERN.test(host)) throw new SecretError(`invalid host "${host}": give a bare host name such as api.example.com`);
    if (out.includes(host)) continue;
    if (out.length === MAX_HOSTS) throw new SecretError(`too many hosts: at most ${MAX_HOSTS} hosts for one secret`);
    out.push(host);
  }
  return out;
}

function metadataOf(entry) {
  const meta = { name: entry.name, kind: entry.source === 'op' ? 'op' : entry.kind, allowedHosts: [...entry.allowedHosts], updatedAt: entry.updatedAt };
  return entry.source === 'op' ? { ...meta, policy: entry.policy, grantUntil: entry.grantUntil } : meta;
}

/**
 * Stores or replaces the value of NAME. `kind` is `env` (plain value, readable by commands) or `protected` (the value
 * reaches the outside only through the egress proxy). Returns the metadata, never the value.
 */
export function setSecret(dir, { name, kind = 'protected', value, allowedHosts = [] }, now = Date.now()) {
  validateName(name);
  validateKind(kind);
  if (typeof value !== 'string' || value.length === 0) throw new SecretError('the secret value is empty');
  if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) throw new SecretError('the secret value is larger than 64 KiB');
  const hosts = normalizeHosts(allowedHosts);
  return withLock(storeLock(dir), () => {
    const data = readStore(dir);
    const entry = { name, kind, value, allowedHosts: hosts, updatedAt: new Date(now).toISOString() };
    data.entries = [...data.entries.filter((e) => e.name !== name), entry];
    data.requests = data.requests.filter((r) => r.name !== name);
    writeStore(dir, data);
    return metadataOf(entry);
  });
}

/**
 * Stores a 1Password item under NAME: its reference and policy, no value. `auto` items are substituted; `approve` items only under
 * a grant from grantOp, which lasts grantTtlHours; `deny` items never. Returns the metadata.
 */
export function setOpItem(dir, { name, ref, policy, grantTtlHours = 1, allowedHosts = [] }, now = Date.now()) {
  validateName(name);
  if (typeof ref !== 'string' || !OP_REFERENCE.test(ref)) throw new SecretError('the 1Password reference must be op://vault/item/field');
  if (!POLICIES.includes(policy)) throw new SecretError(`invalid policy "${policy}": use auto, approve or deny`);
  if (!Number.isInteger(grantTtlHours) || grantTtlHours < 1 || grantTtlHours > MAX_GRANT_TTL_HOURS) {
    throw new SecretError(`grantTtlHours must be a whole number from 1 to ${MAX_GRANT_TTL_HOURS}`);
  }
  const hosts = normalizeHosts(allowedHosts);
  return withLock(storeLock(dir), () => {
    const data = readStore(dir);
    const entry = { name, source: 'op', ref, policy, grantTtlHours, grantUntil: null, allowedHosts: hosts, updatedAt: new Date(now).toISOString() };
    data.entries = [...data.entries.filter((e) => e.name !== name), entry];
    data.requests = data.requests.filter((r) => r.name !== name);
    data.nonces = data.nonces.filter((n) => n.name !== name);
    writeStore(dir, data);
    return metadataOf(entry);
  });
}

/** Grants an approve item for its grantTtlHours from now. Returns the metadata, never a value. */
export function grantOp(dir, name, now = Date.now()) {
  validateName(name);
  return withLock(storeLock(dir), () => {
    const data = readStore(dir);
    const entry = data.entries.find((e) => e.name === name);
    if (!entry || entry.source !== 'op') throw new SecretError(`no 1Password item named ${name}`);
    if (entry.policy !== 'approve') throw new SecretError(`${name} has the ${entry.policy} policy: only approve items take a grant`);
    entry.grantUntil = new Date(now + entry.grantTtlHours * 3_600_000).toISOString();
    writeStore(dir, data);
    return metadataOf(entry);
  });
}

/** True while the grant of an approve item has not run out. */
export function grantActive(entry, now = Date.now()) {
  return typeof entry.grantUntil === 'string' && Date.parse(entry.grantUntil) > now;
}

/** Metadata of every stored secret, in the order they were stored. */
export function listSecrets(dir) {
  return readStore(dir).entries.map(metadataOf);
}

/** Removes NAME. Returns whether an entry existed. */
export function deleteSecret(dir, name) {
  validateName(name);
  return withLock(storeLock(dir), () => {
    const data = readStore(dir);
    const before = data.entries.length;
    data.entries = data.entries.filter((e) => e.name !== name);
    data.nonces = data.nonces.filter((n) => n.name !== name);
    if (data.entries.length === before) return false;
    writeStore(dir, data);
    return true;
  });
}

/**
 * Records that the agent asks for NAME. Returns `stored` with the metadata when the value is already there, otherwise
 * `pending` with the command that the person runs in a terminal: the hosts the agent gave are on that command, so the person sees
 * them and sets them with the value. The value is never an input of this call.
 */
export function requestSecret(dir, { name, reason = '', allowedHosts = [] }, now = Date.now()) {
  validateName(name);
  if (typeof reason !== 'string' || reason.length > MAX_REASON_CHARS || /[\r\n]/.test(reason)) {
    throw new SecretError(`reason must be one line of at most ${MAX_REASON_CHARS} characters`);
  }
  const hosts = normalizeHosts(allowedHosts);
  return withLock(storeLock(dir), () => {
    const data = readStore(dir);
    const entry = data.entries.find((e) => e.name === name);
    if (entry) return { state: 'stored', ...metadataOf(entry) };
    data.requests = [...data.requests.filter((r) => r.name !== name), { name, reason, allowedHosts: hosts, requestedAt: new Date(now).toISOString() }]
      .slice(-MAX_REQUESTS);
    writeStore(dir, data);
    const hostFlags = hosts.map((host) => ` --host ${host}`).join('');
    return { state: 'pending', name, command: `omc secret set ${name}${hostFlags}` };
  });
}

/**
 * Issues a one-use nonce for NAME, valid for NONCE_TTL_MS. Only its SHA-256 digest is stored. Expired nonces are pruned.
 */
export function issueNonce(dir, name, now = Date.now()) {
  validateName(name);
  return withLock(storeLock(dir), () => {
    const data = readStore(dir);
    if (!data.entries.some((e) => e.name === name)) throw new SecretError(`no secret named ${name}`);
    const nonce = randomBytes(32).toString('base64url');
    data.nonces = data.nonces.filter((n) => n.expiresAt > now);
    data.nonces.push({ name, digest: digestOf(nonce), expiresAt: now + NONCE_TTL_MS });
    writeStore(dir, data);
    return nonce;
  });
}

function digestOf(nonce) {
  return createHash('sha256').update(nonce).digest('hex');
}

/**
 * What a nonce for NAME reads: `{ source: 'env', value }` for a stored value, or `{ source: 'op', ref }` for a 1Password item (the
 * caller reads the reference with opRead). The nonce is spent by this call whatever the outcome, so a second use of the same
 * nonce fails, and so does a nonce older than NONCE_TTL_MS.
 */
export function redeemNonceTarget(dir, name, nonce, now = Date.now()) {
  validateName(name);
  if (typeof nonce !== 'string' || nonce.length === 0) throw new SecretError('a nonce is required');
  const digest = digestOf(nonce);
  return withLock(storeLock(dir), () => {
    const data = readStore(dir);
    const index = data.nonces.findIndex((n) => n.name === name && n.digest === digest);
    if (index === -1) throw new SecretError('the nonce is not valid for this secret or was already used');
    const [spent] = data.nonces.splice(index, 1);
    writeStore(dir, data);
    if (spent.expiresAt <= now) throw new SecretError('the nonce has expired');
    const entry = data.entries.find((e) => e.name === name);
    if (!entry) throw new SecretError(`no secret named ${name}`);
    // The policy is checked again at the read: a nonce from the hook may be redeemed minutes later, after a grant ran out.
    if (entry.source === 'op' && entry.policy === 'deny') throw new SecretError(`${name} has the deny policy: it is not read`);
    if (entry.source === 'op' && entry.policy === 'approve' && !grantActive(entry, now)) {
      throw new SecretError(`${name} has no active grant: it is not read`);
    }
    return entry.source === 'op' ? { source: 'op', ref: entry.ref } : { source: 'env', value: entry.value };
  });
}

/** The value of NAME for a nonce issued for it. Stored values only: a 1Password item is read through redeemNonceTarget. */
export function redeemNonce(dir, name, nonce, now = Date.now()) {
  const target = redeemNonceTarget(dir, name, nonce, now);
  if (target.source !== 'env') throw new SecretError(`${name} is a 1Password item: its value is read with omc secret get`);
  return target.value;
}

/** The stored values with their kind and hosts, for the hook and the proxy. Internal: never print the result. */
export function loadEntries(dir) {
  return readStore(dir).entries.map((e) => ({ ...e, allowedHosts: [...e.allowedHosts] }));
}

/** Pending requests, metadata only. */
export function listRequests(dir) {
  return readStore(dir).requests.map((r) => ({ name: r.name, reason: r.reason, allowedHosts: [...r.allowedHosts], requestedAt: r.requestedAt }));
}
