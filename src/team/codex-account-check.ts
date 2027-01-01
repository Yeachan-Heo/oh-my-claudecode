/**
 * Reads the model list and the usage windows of one Codex account, with a short-lived cache on disk.
 *
 * The account is identified by the program, the Codex home and the modification time of its auth.json. The file is only
 * stat-ed: its content is never read. A new sign-in changes the modification time and so ends the cached entry. Every
 * outcome is cached, timeouts and errors too, so that the next start does not wait for codex again.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { codexDiscoveryTimeoutMs, discoverCodexModels, type CodexModelDiscovery } from '../lib/codex-model-discovery.js';
import { getOmcConfigDir } from '../utils/config-dir.js';

const CACHE_FILE = 'codex-account-check.json';
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 8;
const CHECK_TIMEOUT_CAP_MS = 5_000;
const EXIT_GRACE_MS = 30_000;

interface CacheEntry {
  key: string;
  /** Unix time in milliseconds when the result was obtained. */
  at: number;
  result: CodexModelDiscovery;
}

export interface CodexAccountOptions {
  /** Program started with the `app-server` argument. */
  binary: string;
  /** Codex home of the account: the directory that holds its auth.json. */
  home: string;
  /** Environment of the app-server. It selects the account, so its CODEX_HOME is the same `home`. */
  env: NodeJS.ProcessEnv;
  /** Skips the cached result and asks codex again. The new result is cached as well. */
  fresh?: boolean;
}

/** Discoveries that are running now, so that concurrent reads of one account share one run. */
const running = new Map<string, Promise<CodexModelDiscovery>>();

/** The model list and usage windows of the account. Resolves on every outcome; never rejects. */
export async function readCodexAccount(options: CodexAccountOptions): Promise<CodexModelDiscovery> {
  const key = accountKey(options.binary, options.home);
  if (!options.fresh) {
    const cached = freshEntry(key);
    if (cached) return cached.result;
    const pending = running.get(key);
    if (pending) return pending;
  }
  const run = discover(key, options);
  if (options.fresh) return run;
  running.set(key, run);
  try {
    return await run;
  } finally {
    running.delete(key);
  }
}

function accountKey(binary: string, home: string): string {
  return createHash('sha256').update(JSON.stringify([binary, home, authMtimeMs(home)])).digest('hex');
}

/** Modification time of auth.json in milliseconds. A missing or unreadable file counts as 0. */
function authMtimeMs(home: string): number {
  try {
    return statSync(join(home, 'auth.json')).mtimeMs;
  } catch {
    return 0;
  }
}

async function discover(key: string, options: CodexAccountOptions): Promise<CodexModelDiscovery> {
  const result = await discoverCodexModels({
    binary: options.binary,
    env: options.env,
    timeoutMs: Math.min(codexDiscoveryTimeoutMs(), CHECK_TIMEOUT_CAP_MS),
    exitGraceMs: EXIT_GRACE_MS,
    rateLimits: true,
  });
  storeEntry({ key, at: Date.now(), result });
  return result;
}

function freshEntry(key: string): CacheEntry | undefined {
  const now = Date.now();
  return readCache().find((entry) => entry.key === key && now - entry.at >= 0 && now - entry.at < CACHE_TTL_MS);
}

/** Puts the entry first, drops the older entry of the same account and the expired ones, and keeps the newest eight. */
function storeEntry(entry: CacheEntry): void {
  const now = Date.now();
  const kept = readCache().filter((other) => other.key !== entry.key && now - other.at >= 0 && now - other.at < CACHE_TTL_MS);
  const entries = [entry, ...kept].slice(0, CACHE_MAX_ENTRIES);
  const file = cacheFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteJsonSync(file, entries);
  } catch {
    // The cache only saves a question to codex. Without it the next start asks again, so the result is still returned.
  }
}

function cacheFile(): string {
  return join(getOmcConfigDir(), CACHE_FILE);
}

function readCache(): CacheEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(cacheFile(), 'utf8'));
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter(isCacheEntry) : [];
}

function isCacheEntry(value: unknown): value is CacheEntry {
  const entry = value as Partial<CacheEntry> | null | undefined;
  return typeof entry?.key === 'string' && typeof entry.at === 'number' && typeof entry.result === 'object' && entry.result !== null;
}
