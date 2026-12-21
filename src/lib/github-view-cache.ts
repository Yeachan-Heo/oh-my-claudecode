/**
 * Memory of the github_view results: one JSON file per view, in the plugin data directory (outside a plugin, in the OMC
 * state directory). The file name is a hash of the credential fingerprint, the repository, the kind, the number and the
 * comments flag, so neither a token nor the gh hosts file is ever written. Ported from the view cache of gajae-code
 * (packages/coding-agent/src/tools/github-cache.ts, MIT): the TTL rules, the single background refresh per view and the
 * freshness notes follow it. The store is JSON files, not SQLite, because the plugin may run without better-sqlite3.
 */

import { createHash, randomBytes } from 'crypto';
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { runGhProcess } from './gh-process.js';
import { atomicWriteJsonSync } from './atomic-write.js';
import { getGlobalOmcStatePath } from '../utils/paths.js';


export type ViewKind = 'issue' | 'pr' | 'pr-diff';
export type ViewStatus = 'fresh' | 'stale' | 'miss' | 'disabled';

export interface ViewCredential {
  /** The highest-precedence token variable for the target host; the fetch subprocess is bound to this token. */
  variable: 'GH_TOKEN' | 'GH_ENTERPRISE_TOKEN';
  token: string;
  /** The resolved target host, pinned as GH_HOST so an unqualified repository cannot drift to another host. */
  host: string;
}

export interface ViewRequest {
  repo: string;
  kind: ViewKind;
  number: number;
  comments: boolean;
  /** Whether a pr with comments also fetches its inline review comments. Default true. */
  inlineComments?: boolean;
  refresh: boolean;
  /** Session working directory used to resolve relative gh configuration paths. Default process.cwd(). */
  workingDirectory?: string;
  /** Fetches the view text from gh with the fingerprinted credential, or ambient auth when the cache is disabled. */
  fetchView: (credential?: ViewCredential) => Promise<string>;
}

export interface ViewResult {
  text: string;
  status: ViewStatus;
  fetchedAt: number;
}

interface StoredView {
  fetchedAt: number;
  fetchStartedAt?: number;
  fetchOrder?: string;
  text: string;
}

const DEFAULT_SOFT_TTL_SEC = 300;
const DEFAULT_HARD_TTL_SEC = 7 * 24 * 60 * 60;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const GH_TOKEN_TIMEOUT_MS = 5_000;
const PUBLIC_TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
const ENTERPRISE_TOKEN_VARIABLES = ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'] as const;
const VIEW_FILE = /^[0-9a-f]{64}\.json$/;

let lastSweepAt: number | undefined;
// One background refresh per view file: a second stale read while it runs does not start another.
const refreshing = new Map<string, Promise<void>>();
// The newest fetch started for each view file: an older fetch never publishes over a newer one.
const latestFetch = new Map<string, number>();
let nextFetchSeq = 0;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A TTL variable in seconds: a non-negative number, anything else (unset, empty, negative, not a number) means the default. */
function ttlMs(value: string | undefined, fallbackSec: number): number {
  const sec = value === undefined || value.trim() === '' ? Number.NaN : Number(value);
  return (Number.isFinite(sec) && sec >= 0 ? sec : fallbackSec) * 1000;
}

function softTtlMs(): number {
  return ttlMs(process.env.OMC_GITHUB_CACHE_SOFT_TTL_SEC, DEFAULT_SOFT_TTL_SEC);
}

function hardTtlMs(): number {
  return ttlMs(process.env.OMC_GITHUB_CACHE_HARD_TTL_SEC, DEFAULT_HARD_TTL_SEC);
}

function cacheDir(): string {
  const pluginData = process.env.CLAUDE_PLUGIN_DATA;
  return pluginData ? join(pluginData, 'github-cache') : getGlobalOmcStatePath('github-cache');
}

function ghConfigDir(cwd: string): string {
  if (process.env.GH_CONFIG_DIR) return resolve(cwd, process.env.GH_CONFIG_DIR);
  if (process.env.XDG_CONFIG_HOME) return join(resolve(cwd, process.env.XDG_CONFIG_HOME), 'gh');
  const appData = process.env.AppData ?? process.env.APPDATA;
  if (process.platform === 'win32' && appData) return join(resolve(cwd, appData), 'GitHub CLI');
  return join(homedir(), '.config', 'gh');
}

function readHostsFile(cwd: string): string | undefined {
  try {
    return readFileSync(join(ghConfigDir(cwd), 'hosts.yml'), 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * The token of the active gh account when the target host has no token environment variable. gh may keep the token in
 * the system keyring, so the hosts file alone does not identify the credential: a replaced token must change the
 * fingerprint.
 */
async function activeGhToken(host: string, cwd: string): Promise<string | undefined> {
  try {
    const stdout = await runGhProcess(['auth', 'token', '--hostname', host], {
      timeoutMs: GH_TOKEN_TIMEOUT_MS,
      maxBufferBytes: 1024 * 1024,
      cwd,
    });
    const token = stdout.trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

/**
 * gh's canonical host: subdomains of github.com and github.localhost use the base host, and a ghe.com tenant keeps
 * its first tenant label (the last three labels). Ports, trailing dots and other hosts are left as they are.
 */
export function normalizeGhHost(host: string): string {
  const lower = host.toLowerCase();
  if (lower === 'github.com' || lower.endsWith('.github.com')) return 'github.com';
  if (lower === 'github.localhost' || lower.endsWith('.github.localhost')) return 'github.localhost';
  if (lower.endsWith('.ghe.com')) {
    const labels = lower.split('.');
    return labels.slice(-3).join('.');
  }
  return lower;
}

/** The host key of a top-level YAML mapping line, with comments and quoted keys handled. */
function yamlTopLevelKey(line: string): string | undefined {
  if (!line || /^\s/.test(line) || line.startsWith('#') || line === '---' || line === '...') return undefined;
  let key = '';
  let index = 0;
  const quote = line[0];
  if (quote === '"') {
    index = 1;
    let closed = false;
    while (index < line.length) {
      if (line[index] === '\\') {
        index += 2;
        continue;
      }
      if (line[index] === '"') {
        closed = true;
        break;
      }
      index += 1;
    }
    if (!closed) return undefined;
    const raw = line.slice(0, index + 1);
    try {
      const decoded: unknown = JSON.parse(raw);
      if (typeof decoded !== 'string') return undefined;
      key = decoded;
    } catch {
      // YAML-only escape in a double-quoted key: treat as unsupported and disable reuse
      return undefined;
    }
    index += 1;
    while (line[index] === ' ' || line[index] === '\t') index += 1;
    if (line[index] !== ':') return undefined;
    index += 1;
  } else if (quote === "'") {
    index = 1;
    let closed = false;
    while (index < line.length) {
      const ch = line[index];
      if (ch === "'") {
        if (line[index + 1] === "'") {
          key += "'";
          index += 2;
          continue;
        }
        index += 1;
        closed = true;
        break;
      }
      key += ch;
      index += 1;
    }
    if (!closed) return undefined;
    while (line[index] === ' ' || line[index] === '\t') index += 1;
    if (line[index] !== ':') return undefined;
    index += 1;
  } else {
    const separator = line.search(/:(?:[ \t]|$)/);
    if (separator <= 0) return undefined;
    key = line.slice(0, separator).trimEnd();
    index = separator + 1;
  }
  if (!key || key.startsWith('#') || !/^[\w.-]+(?::\d+)?$/.test(key)) return undefined;
  return key;
}

function jsonTopLevelKeys(text: string): string[] | undefined {
  let index = 0;
  const skipSpace = (): void => {
    while (/\s/.test(text[index] ?? '')) index += 1;
  };
  const scanString = (): string | undefined => {
    const start = index;
    if (text[index] !== '"') return undefined;
    index += 1;
    while (index < text.length) {
      if (text[index] === '\\') {
        index += 2;
        continue;
      }
      if (text[index] === '"') {
        index += 1;
        try {
          const value: unknown = JSON.parse(text.slice(start, index));
          return typeof value === 'string' ? value : undefined;
        } catch {
          return undefined;
        }
      }
      index += 1;
    }
    return undefined;
  };
  skipSpace();
  if (text[index] !== '{') return undefined;
  index += 1;
  const keys: string[] = [];
  skipSpace();
  if (text[index] === '}') return keys;
  for (;;) {
    skipSpace();
    const key = scanString();
    if (key === undefined) return undefined;
    keys.push(key);
    skipSpace();
    if (text[index] !== ':') return undefined;
    index += 1;
    let depth = 0;
    for (;;) {
      skipSpace();
      const ch = text[index];
      if (ch === undefined) return undefined;
      if (ch === '"') {
        if (scanString() === undefined) return undefined;
        continue;
      }
      if (ch === '{' || ch === '[') {
        depth += 1;
        index += 1;
        continue;
      }
      if (ch === '}' || ch === ']') {
        if (depth === 0) {
          if (ch === '}') return keys;
          return undefined;
        }
        depth -= 1;
        index += 1;
        continue;
      }
      if (ch === ',' && depth === 0) {
        index += 1;
        break;
      }
      index += 1;
    }
  }
}

/**
 * The top-level host names of a gh hosts.yml document. A compact JSON root mapping is supported; any other
 * unsupported YAML form returns undefined so that credential reuse is disabled rather than guessed.
 */
function configuredHosts(hosts: string): string[] | undefined {
  const text = hosts.replace(/^\uFEFF/, '');
  const trimmed = text.trim();
  if (!trimmed) return [];
  let flowText = trimmed;
  while (/^---(\s|$)/.test(flowText)) flowText = flowText.slice(3).trimStart();
  if (flowText.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(flowText);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const keys = jsonTopLevelKeys(flowText);
        if (keys === undefined || new Set(keys).size !== keys.length) return undefined;
        return keys.map(normalizeGhHost);
      }
    } catch {
      // unsupported flow-style YAML: fall through to disable reuse
    }
    return undefined;
  }
  if (flowText.startsWith('[')) return undefined;
  const lines = text.split(/\r?\n/);
  const entries: Array<{ indent: number; text: string }> = [];
  let hasContent = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmedStart = line.trimStart();
    if (!trimmedStart || trimmedStart.startsWith('#')) continue;
    const marker = /^(---|\.\.\.)(?=\s|$)/.exec(trimmedStart);
    if (marker) {
      const rest = trimmedStart.slice(3).trim();
      if (rest && !rest.startsWith('#')) return undefined;
      if (hasContent) {
        if (marker[1] === '---') return undefined;
        const hasMore = lines.slice(index + 1).some((next) => {
          const trimmedNext = next.trimStart();
          return trimmedNext && !trimmedNext.startsWith('#');
        });
        if (hasMore) return undefined;
      }
      continue;
    }
    hasContent = true;
    entries.push({ indent: line.length - trimmedStart.length, text: trimmedStart });
  }
  if (entries.length === 0) return [];
  const rootIndent = Math.min(...entries.map((entry) => entry.indent));
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.indent > rootIndent) continue;
    const key = yamlTopLevelKey(entry.text);
    if (key === undefined) return undefined;
    names.push(normalizeGhHost(key));
  }
  return names;
}

/** gh's default host: GH_HOST, else the only configured host in hosts.yml, else github.com. */
function defaultGhHost(hosts: string[]): string {
  if (process.env.GH_HOST) return normalizeGhHost(process.env.GH_HOST);
  return hosts.length === 1 ? hosts[0] : 'github.com';
}

/** The host of a `[HOST/]OWNER/REPO` repository, or gh's default host when none is given. */
function targetHost(repo: string | undefined, hosts: string[]): string {
  const parts = repo?.split('/') ?? [];
  if (parts.length === 3 && parts[0]) return normalizeGhHost(parts[0]);
  return defaultGhHost(hosts);
}

/** gh treats github.com, its ghe.com subdomains and github.localhost as public hosts; all others are Enterprise. */
function isPublicHost(host: string): boolean {
  const normalized = normalizeGhHost(host);
  return normalized === 'github.com' || normalized === 'github.localhost' || normalized.endsWith('.ghe.com');
}

interface ResolvedAuth {
  key: string;
  credential: ViewCredential;
}

async function resolveAuth(repo?: string, cwd = process.cwd()): Promise<ResolvedAuth | undefined> {
  const hostsFile = readHostsFile(cwd);
  const configured = hostsFile === undefined ? [] : configuredHosts(hostsFile);
  if (configured === undefined) return undefined;
  const host = targetHost(repo, configured);
  const parts = [`host:${host}`];
  let found = false;
  let effective: { name: string; value: string } | undefined;
  const variables = isPublicHost(host) ? PUBLIC_TOKEN_VARIABLES : ENTERPRISE_TOKEN_VARIABLES;
  for (const name of variables) {
    const value = process.env[name];
    if (value) {
      found = true;
      effective = { name, value };
      parts.push(`${name}=${value}`);
      break;
    }
  }
  if (hostsFile !== undefined) {
    found = true;
    parts.push(`hosts:${hostsFile}`);
  }
  if (!found) return undefined;
  let token = effective?.value;
  if (token === undefined) {
    token = await activeGhToken(host, cwd);
    if (token === undefined) return undefined;
    parts.push(`token:${token}`);
  }
  const key = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const variable = isPublicHost(host) ? 'GH_TOKEN' : 'GH_ENTERPRISE_TOKEN';
  return { key, credential: { variable, token, host } };
}

/**
 * Fingerprint of the gh credentials of the requested repository host, or undefined when there is none, and then
 * nothing is stored. It hashes the target host, its effective token variable or active token from gh, and the gh hosts
 * file, so a stored view is handed out only to the same credentials. Without a token that can be included, reuse is
 * disabled.
 */
export async function credentialAuthKey(repo?: string, cwd = process.cwd()): Promise<string | undefined> {
  return (await resolveAuth(repo, cwd))?.key;
}

/** The file that holds one view: a hash of `authKey|owner/name|kind|number|comments|inlineComments`. */
export function viewFileName(
  authKey: string,
  repo: string,
  kind: ViewKind,
  number: number,
  comments: boolean,
  inlineComments = true,
): string {
  const key = `${authKey}|${repo}|${kind}|${number}|${comments}|${comments ? inlineComments : false}`;
  return `${createHash('sha256').update(key).digest('hex')}.json`;
}

function isStoredView(value: unknown): value is StoredView {
  const view = value as Partial<StoredView> | null;
  return (
    typeof view === 'object' &&
    view !== null &&
    typeof view.fetchedAt === 'number' &&
    (view.fetchStartedAt === undefined || typeof view.fetchStartedAt === 'number') &&
    (view.fetchOrder === undefined || (typeof view.fetchOrder === 'string' && /^\d+$/.test(view.fetchOrder))) &&
    typeof view.text === 'string'
  );
}

function readStoredView(dir: string, file: string): StoredView | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    return isStoredView(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Best effort: a view that cannot be stored is still returned, and the reason goes to stderr. */
function writeStoredView(dir: string, file: string, view: StoredView, fence: LockFence): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    atomicWriteJsonSync(join(dir, file), view, {
      beforeRename: () => {
        if (!fence.owned()) throw new Error('view cache lock ownership was lost before publication');
      },
    });
    return true;
  } catch (error) {
    console.error(`github_view: the view was not stored: ${message(error)}`);
    return false;
  }
}

interface StoredOrder {
  startedAt: number;
  order?: string;
}

function storedOrderPath(dir: string, file: string): string {
  return join(`${dir}-orders`, file);
}

function isStoredOrder(value: unknown): value is StoredOrder {
  const order = value as Partial<StoredOrder> | null;
  return (
    typeof order === 'object' &&
    order !== null &&
    typeof order.startedAt === 'number' &&
    (order.order === undefined || (typeof order.order === 'string' && /^\d+$/.test(order.order)))
  );
}

function readStoredOrder(dir: string, file: string): StoredOrder | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(storedOrderPath(dir, file), 'utf8'));
    return isStoredOrder(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Stored beside (not in) the view directory, so expiring a payload never removes the cross-process publication fence. */
function writeStoredOrder(dir: string, file: string, order: StoredOrder, fence: LockFence): boolean {
  try {
    const orderDir = `${dir}-orders`;
    mkdirSync(orderDir, { recursive: true, mode: 0o700 });
    chmodSync(orderDir, 0o700);
    atomicWriteJsonSync(storedOrderPath(dir, file), order, {
      beforeRename: () => {
        if (!fence.owned()) throw new Error('view cache lock ownership was lost before publication');
      },
    });
    return true;
  } catch (error) {
    console.error(`github_view: the view ordering was not stored: ${message(error)}`);
    return false;
  }
}

function removeStoredView(dir: string, file: string): void {
  try {
    rmSync(join(dir, file), { force: true });
  } catch (error) {
    console.error(`github_view: could not remove a stored view: ${message(error)}`);
  }
}

/** Removes the stored views past the hard TTL (and unreadable ones) at most once per SWEEP_INTERVAL_MS in this process. */
async function sweepIfDue(dir: string, hardMs: number, now: number): Promise<void> {
  if (lastSweepAt !== undefined && now - lastSweepAt < SWEEP_INTERVAL_MS) return;
  lastSweepAt = now;
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return; // no directory yet: nothing is stored
  }
  const sweepDeadline = performance.now() + LOCK_TIMEOUT_MS;
  for (const file of files) {
    if (!VIEW_FILE.test(file)) continue;
    const stored = readStoredView(dir, file);
    if (stored !== undefined && now - stored.fetchedAt <= hardMs) continue;
    try {
      await withFileLock(
        dir,
        file,
        () => {
          // Re-check under the publication lock: another process may have replaced the expired view.
          const latest = readStoredView(dir, file);
          if (latest !== undefined && Date.now() - latest.fetchedAt <= hardMs) return;
          removeStoredView(dir, file);
        },
        sweepDeadline,
      );
    } catch (error) {
      console.error(`github_view: could not remove a stored view: ${message(error)}`);
    }
  }
}

interface FetchClaim {
  seq: number;
  startedAt: number;
  order: string;
}

function claimFetch(file: string): FetchClaim {
  const seq = ++nextFetchSeq;
  const startedAt = Date.now();
  const order = process.hrtime.bigint().toString();
  latestFetch.set(file, seq);
  return { seq, startedAt, order };
}

function releaseFetch(file: string, seq: number): void {
  if (latestFetch.get(file) === seq) latestFetch.delete(file);
}

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 2_000;
const LOCK_STALE_MS = 30_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function newLockToken(): string {
  return `${process.pid}:${randomBytes(16).toString('hex')}`;
}

/** A lock whose token names a live process is never reclaimed, even if its mtime is stale. */
function lockOwnerIsAlive(lock: string): boolean {
  let content: string;
  try {
    content = readFileSync(lock, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const pid = Number.parseInt(content.split(':', 1)[0], 10);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Create a lock file exclusively and write its complete token; remove a newly created file when initialization fails. */
function createOwnedLock(path: string, token: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    const bytes = Buffer.from(token, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error('view cache lock token write failed');
      offset += written;
    }
    closeSync(fd);
    return true;
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    try {
      rmSync(path, { force: true });
    } catch {
      // best-effort cleanup of the incomplete lock
    }
    throw error;
  }
}

async function acquireReaperLock(lock: string, deadline: number): Promise<string> {
  const reaper = `${lock}.reap`;
  for (;;) {
    const token = newLockToken();
    if (createOwnedLock(reaper, token)) return token;
    try {
      const info = lstatSync(reaper);
      if (info.isSymbolicLink()) throw new Error('view cache lock is a symlink');
      if (Date.now() - info.mtimeMs > LOCK_STALE_MS) throw new Error('stale view cache reaper lock requires cleanup');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (performance.now() > deadline) throw new Error('timed out waiting for the view cache reaper lock');
    await sleep(LOCK_RETRY_MS);
  }
}

function releaseReaperLock(lock: string, token: string): void {
  const reaper = `${lock}.reap`;
  try {
    if (readFileSync(reaper, 'utf8') === token) rmSync(reaper, { force: true });
  } catch {
    // Best-effort cleanup; a missing reaper lock means it was already released.
  }
}

async function releaseOwnedLock(lock: string, token: string): Promise<void> {
  let reaperToken: string | undefined;
  let reaperError: unknown;
  try {
    reaperToken = await acquireReaperLock(lock, performance.now() + LOCK_TIMEOUT_MS);
  } catch (error) {
    // A failed reaper acquisition must not abandon the main lock: while this process is alive no other writer can
    // reclaim a lock that carries its PID, so remove our own lock directly instead of disabling persistence.
    reaperError = error;
  }
  try {
    let current: string | undefined;
    try {
      current = readFileSync(lock, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (current === token) rmSync(lock, { force: true });
  } finally {
    if (reaperToken !== undefined) releaseReaperLock(lock, reaperToken);
  }
  if (reaperError !== undefined) throw reaperError;
}

async function reclaimStaleLock(lock: string, deadline: number): Promise<void> {
  const reaperToken = await acquireReaperLock(lock, deadline);
  try {
    try {
      const info = lstatSync(lock);
      if (info.isSymbolicLink()) throw new Error('view cache lock is a symlink');
      if (Date.now() - info.mtimeMs > LOCK_STALE_MS && !lockOwnerIsAlive(lock)) rmSync(lock, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  } finally {
    releaseReaperLock(lock, reaperToken);
  }
}

interface LockFence {
  owned(): boolean;
}

async function withFileLock<T>(
  dir: string,
  file: string,
  fn: (fence: LockFence) => T,
  deadline = performance.now() + LOCK_TIMEOUT_MS,
): Promise<T> {
  const lock = join(dir, `${file}.lock`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (;;) {
    const token = newLockToken();
    if (createOwnedLock(lock, token)) {
      const fence: LockFence = {
        owned: () => {
          try {
            return readFileSync(lock, 'utf8') === token;
          } catch {
            return false;
          }
        },
      };
      try {
        return fn(fence);
      } finally {
        await releaseOwnedLock(lock, token);
      }
    }
    try {
      const info = lstatSync(lock);
      if (info.isSymbolicLink()) throw new Error('view cache lock is a symlink');
      if (Date.now() - info.mtimeMs > LOCK_STALE_MS && !lockOwnerIsAlive(lock)) await reclaimStaleLock(lock, deadline);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (performance.now() > deadline) throw new Error('timed out waiting for the view cache lock');
    await sleep(LOCK_RETRY_MS);
  }
}

async function publishIfLatest(dir: string, file: string, claim: FetchClaim, text: string): Promise<boolean> {
  if (latestFetch.get(file) !== claim.seq) return false;
  try {
    return await withFileLock(dir, file, (fence) => {
      // A fetch older than the hard TTL must not resurrect after a newer view expired and lost its ordering record.
      if (Date.now() - claim.startedAt > hardTtlMs()) return false;
      // Another process may have published a later-started fetch while this one was running; never roll it back.
      const existing = readStoredView(dir, file);
      const storedOrder = readStoredOrder(dir, file);
      const fences: StoredOrder[] = [];
      if (existing !== undefined) {
        fences.push({ startedAt: existing.fetchStartedAt ?? existing.fetchedAt, order: existing.fetchOrder });
      }
      if (storedOrder !== undefined) fences.push(storedOrder);
      for (const known of fences) {
        if (known.startedAt > claim.startedAt) return false;
        if (known.startedAt === claim.startedAt && known.order !== undefined && BigInt(known.order) > BigInt(claim.order)) {
          return false;
        }
      }
      // A paused owner may have lost its expired lock to a reclaimer; do not write through a stale fence.
      if (!fence.owned()) return false;
      if (
        !writeStoredView(
          dir,
          file,
          { fetchedAt: Date.now(), fetchStartedAt: claim.startedAt, fetchOrder: claim.order, text },
          fence,
        )
      ) {
        return false;
      }
      return writeStoredOrder(dir, file, { startedAt: claim.startedAt, order: claim.order }, fence);
    });
  } catch (error) {
    console.error(`github_view: the view was not stored: ${message(error)}`);
    return false;
  } finally {
    releaseFetch(file, claim.seq);
  }
}

function scheduleRefresh(dir: string, file: string, fetchView: () => Promise<string>): void {
  if (refreshing.has(file)) return;
  const claim = claimFetch(file);
  const job = fetchView()
    .then(async (text) => {
      await publishIfLatest(dir, file, claim, text);
    })
    .catch((error: unknown) => {
      console.error(`github_view: background refresh failed: ${message(error)}`);
    })
    .finally(() => {
      releaseFetch(file, claim.seq);
      refreshing.delete(file);
    });
  refreshing.set(file, job);
}

/** The first line of a view: how old the text is. Shown outside the untrusted frame. */
export function formatFreshnessNote(status: ViewStatus, fetchedAt: number, now: number = Date.now()): string {
  if (status === 'miss') return 'Fetched live';
  if (status === 'disabled') return 'Cache disabled; fetched live';
  const ageSec = Math.max(0, Math.round((now - fetchedAt) / 1000));
  const human = ageSec < 60 ? `${ageSec}s ago` : ageSec < 3600 ? `${Math.round(ageSec / 60)}m ago` : `${Math.round(ageSec / 3600)}h ago`;
  if (status === 'stale') return `Cached: ${human} (refreshing in background)`;
  return `Cached: ${human}`;
}

/**
 * The view of the request: from memory when a stored view is within the soft TTL; a stored view past the soft TTL but
 * within the hard TTL is returned at once and refreshed in the background; otherwise it is fetched now. Nothing is read
 * from memory when `refresh` is set. A failed fetch rejects, and nothing is stored.
 */
export async function getGithubView(request: ViewRequest): Promise<ViewResult> {
  const auth = await resolveAuth(request.repo, request.workingDirectory ?? process.cwd());
  if (auth === undefined) {
    return { text: await request.fetchView(), status: 'disabled', fetchedAt: Date.now() };
  }
  const fetchView = () => request.fetchView(auth.credential);
  const authKey = auth.key;
  const dir = cacheDir();
  const sweepNow = Date.now();
  const hardMs = hardTtlMs();
  await sweepIfDue(dir, hardMs, sweepNow);
  const now = Date.now();
  const inlineComments = request.inlineComments ?? true;
  const file = viewFileName(authKey, request.repo, request.kind, request.number, request.comments, inlineComments);
  if (!request.refresh) {
    const stored = readStoredView(dir, file);
    if (stored !== undefined && now - stored.fetchedAt <= hardMs) {
      if (now - stored.fetchedAt <= softTtlMs()) {
        return { text: stored.text, status: 'fresh', fetchedAt: stored.fetchedAt };
      }
      scheduleRefresh(dir, file, fetchView);
      return { text: stored.text, status: 'stale', fetchedAt: stored.fetchedAt };
    }
  }
  const claim = claimFetch(file);
  let text: string;
  try {
    text = await fetchView();
  } catch (error) {
    releaseFetch(file, claim.seq);
    throw error;
  }
  const fetchedAt = Date.now();
  await publishIfLatest(dir, file, claim, text);
  return { text, status: 'miss', fetchedAt };
}
