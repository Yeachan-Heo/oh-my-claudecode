/**
 * The GitHub read status of the event rules, kept in rule-status.json: the reason each repository's last read failed, and when
 * each repository was last read. No method throws. A status file that cannot be read, parsed or written is logged, and the status
 * is kept in memory for the rest of the process.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { eventWatchStateDir } from '../event-watch/paths.js';

const DAY_MS = 24 * 60 * 60_000;
/** A successful read is written at most this often, unless the caller asks for a write now or a repository's error clears. */
const WRITE_EVERY_MS = 10 * 60_000;

export function ruleStatusFile(dir: string = eventWatchStateDir()): string {
  return join(dir, 'rule-status.json');
}

export interface RuleStatus {
  repos: Record<string, { error: string; at: string }>;
  read: Record<string, string>;
}

export interface RepoStatus {
  lastReadMs(repo: string): number | undefined;
  readOk(repo: string, at: number, writeNow: boolean): void;
  readFailed(repo: string, error: string, at: number): void;
  keepOnly(repos: ReadonlySet<string>): void;
}

interface Loaded {
  repos: Map<string, { error: string; at: string }>;
  read: Map<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** The entries of `map` whose keys are not in `keep` are removed. Returns whether any was removed. */
function keepKeys<V>(map: Map<string, V>, keep: ReadonlySet<string>): boolean {
  let removed = false;
  for (const key of [...map.keys()]) {
    if (keep.has(key)) continue;
    map.delete(key);
    removed = true;
  }
  return removed;
}

/**
 * The status in `file`. A missing file is no record without a log line. A file that cannot be read or parsed is logged with `log`,
 * and the status starts empty. An entry of the wrong shape is no record.
 */
function loadStatus(file: string, log: (line: string) => void): Loaded {
  const loaded: Loaded = { repos: new Map(), read: new Map() };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log(`[event-rules] cannot read ${file}: ${messageOf(error)}`);
    return loaded;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    log(`[event-rules] ignoring ${file}: not valid JSON`);
    return loaded;
  }
  if (!isRecord(parsed)) {
    log(`[event-rules] ignoring ${file}: not a JSON object`);
    return loaded;
  }
  for (const [repo, entry] of Object.entries(recordOf(parsed.repos))) {
    const value = recordOf(entry);
    if (typeof value.error === 'string' && typeof value.at === 'string') loaded.repos.set(repo, { error: value.error, at: value.at });
  }
  for (const [repo, at] of Object.entries(recordOf(parsed.read))) {
    if (typeof at === 'string') loaded.read.set(repo, at);
  }
  return loaded;
}

/**
 * The status of the reads of the repositories in `file`. The file is read on first use, not when this is created. A file that
 * cannot be read or parsed, and a write that fails, are logged with `log`; the status stays in memory.
 */
export function createRepoStatus(file: string, log: (line: string) => void): RepoStatus {
  let status: Loaded | undefined;
  let lastWriteMs: number | undefined;

  function current(): Loaded {
    status ??= loadStatus(file, log);
    return status;
  }

  function save(value: Loaded): void {
    const content: RuleStatus = { repos: Object.fromEntries(value.repos), read: Object.fromEntries(value.read) };
    try {
      atomicWriteJsonSync(file, content);
    } catch (error) {
      log(`[event-rules] cannot write ${file}: ${messageOf(error)}`);
    }
  }

  return {
    lastReadMs(repo) {
      const at = current().read.get(repo);
      if (at === undefined) return undefined;
      const ms = Date.parse(at);
      return Number.isNaN(ms) ? undefined : ms;
    },

    readOk(repo, at, writeNow) {
      const value = current();
      const hadError = value.repos.delete(repo);
      value.read.set(repo, iso(at));
      // A repository whose error clears is written now, so `list` does not keep showing the old error.
      const due = lastWriteMs === undefined || at - lastWriteMs >= WRITE_EVERY_MS;
      if (!writeNow && !hadError && !due) return;
      lastWriteMs = at;
      save(value);
    },

    readFailed(repo, error, at) {
      const value = current();
      value.repos.set(repo, { error, at: iso(at) });
      save(value);
    },

    keepOnly(repos) {
      const value = current();
      const repoErrorsRemoved = keepKeys(value.repos, repos);
      const readRemoved = keepKeys(value.read, repos);
      if (repoErrorsRemoved || readRemoved) save(value);
    },
  };
}

/**
 * Milliseconds without a successful read that matter to a rule: from the later of the last read and the earliest time a rule was
 * enabled, up to 24 h before `now`. Null when that is less than nothing to read, or when no rule is enabled.
 */
export function unreadGap(
  lastReadMs: number | undefined,
  enabledMs: readonly number[],
  now: number,
): { from: number; to: number } | null {
  if (enabledMs.length === 0) return null;
  const from = Math.max(lastReadMs ?? 0, Math.min(...enabledMs));
  const to = now - DAY_MS;
  return from < to ? { from, to } : null;
}
