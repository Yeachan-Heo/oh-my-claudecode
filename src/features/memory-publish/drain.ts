/**
 * Drains the publish queue into the sinks. Each sink runs its own loop over the entries that name it, oldest first. The entry files are
 * rewritten or removed only after every loop has finished, so two loops never edit one file.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { outwardEntry } from './guard.js';
import {
  listPublishQueue,
  publishQueueDir,
  readPublishEntry,
  type PublishEntry,
  type PublishSinkName,
} from './queue.js';

/** Retries after the first attempt of one entry. */
export const PUBLISH_MAX_RETRIES = 5;
/** First wait before a retry, doubled on each attempt. */
export const PUBLISH_BASE_BACKOFF_MS = 1_000;
/** Ceiling on one backoff wait. */
export const PUBLISH_MAX_BACKOFF_MS = 60_000;
/** A Retry-After hint is honored up to this, then clamped. */
export const PUBLISH_MAX_RETRY_AFTER_MS = 5 * 60_000;

export type PublishResult =
  | { kind: 'done' }
  | { kind: 'skip'; reason: string }
  | { kind: 'retry'; reason: string; retryAfterMs?: number }
  | { kind: 'stop'; reason: string };

/**
 * Records a sink's progress on an entry in its queue file at once, so a pass that dies in the middle leaves the progress for the next pass.
 * Only the fields of the patch change; a patch value of undefined removes the field.
 */
export type PublishProgress = (patch: { notionPage?: string }) => void;

export interface PublishSink {
  readonly name: PublishSinkName;
  /** `progress` is given by the drain; a call without it keeps nothing between attempts. */
  publish(entry: PublishEntry, progress?: PublishProgress): Promise<PublishResult>;
}

export interface DrainOptions {
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  maxRetries?: number;
}

export interface DrainReport {
  published: number;
  skipped: number;
  /** A sink that stopped, with the reason. Its entries stay queued. */
  stopped: Partial<Record<PublishSinkName, string>>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Publishes the queued entries with the given sinks. An entry leaves the queue once no sink still names it. Each attempt passes the entry
 * through outwardEntry first: an entry that may not leave is skipped with a reason, and the sink does not see it.
 */
export async function drainPublishQueue(project: string, sinks: PublishSink[], options: DrainOptions = {}): Promise<DrainReport> {
  const sleep = options.sleep ?? defaultSleep;
  const log = options.log ?? (line => console.error(line));
  const maxRetries = options.maxRetries ?? PUBLISH_MAX_RETRIES;
  const dir = publishQueueDir(project);
  const names = listPublishQueue(project);
  const entries = new Map<string, PublishEntry>();
  for (const name of names) {
    const entry = readPublishEntry(dir, name);
    if (entry) entries.set(name, entry);
    else {
      rmSync(join(dir, name), { force: true });
      log(`[memory-publish] removed an unreadable queue file ${name}`);
    }
  }

  const report: DrainReport = { published: 0, skipped: 0, stopped: {} };
  // outcome[sink][name]: 'done' or 'skip' once the sink is finished with the entry.
  const outcomes = new Map<PublishSinkName, Map<string, 'done' | 'skip'>>();

  await Promise.all(sinks.map(async sink => {
    const finished = new Map<string, 'done' | 'skip'>();
    outcomes.set(sink.name, finished);
    for (const [name, entry] of entries) {
      if (!entry.sinks.includes(sink.name)) continue;
      const progress: PublishProgress = patch => {
        Object.assign(entry, patch);
        atomicWriteFileSync(join(dir, name), `${JSON.stringify(entry)}\n`);
      };
      const outcome = await publishWithRetry(project, sink, entry, maxRetries, sleep, log, progress);
      if (outcome.kind === 'stop') {
        report.stopped[sink.name] = outcome.reason;
        log(`[memory-publish] ${sink.name} stopped: ${outcome.reason}; the remaining entries stay queued`);
        return;
      }
      finished.set(name, outcome.kind);
    }
  }));

  for (const [name, entry] of entries) {
    const remaining = entry.sinks.filter(sink => !outcomes.get(sink)?.has(name));
    for (const sink of entry.sinks) {
      const outcome = outcomes.get(sink)?.get(name);
      if (outcome === 'done') report.published += 1;
      if (outcome === 'skip') report.skipped += 1;
    }
    if (remaining.length === 0) {
      rmSync(join(dir, name), { force: true });
    } else if (remaining.length !== entry.sinks.length) {
      atomicWriteFileSync(join(dir, name), `${JSON.stringify({ ...entry, sinks: remaining })}\n`);
    }
  }
  return report;
}

async function publishWithRetry(
  project: string,
  sink: PublishSink,
  entry: PublishEntry,
  maxRetries: number,
  sleep: (ms: number) => Promise<void>,
  log: (line: string) => void,
  progress: PublishProgress,
): Promise<{ kind: 'done' } | { kind: 'skip' } | { kind: 'stop'; reason: string }> {
  for (let attempt = 0; ; attempt++) {
    // Asked again on every attempt: a source switched off-record while the drain runs holds the entry from its next attempt on.
    const outward = outwardEntry(project, entry);
    const result: PublishResult = outward === null
      ? { kind: 'skip', reason: 'it must not leave this computer (off-record, a secret in the title, an unreadable secret store or a public boundary finding)' }
      : await sink.publish(outward, progress);
    if (result.kind === 'done') return { kind: 'done' };
    if (result.kind === 'stop') return { kind: 'stop', reason: result.reason };
    if (result.kind === 'skip') {
      log(`[memory-publish] ${sink.name} skipped ${entry.key}: ${result.reason}`);
      return { kind: 'skip' };
    }
    // The entry stays queued: the sink stops, and the next drain tries the entry again.
    if (attempt >= maxRetries) {
      return { kind: 'stop', reason: `gave up on ${entry.key} after ${maxRetries} retries: ${result.reason}` };
    }
    const backoff = Math.min(PUBLISH_BASE_BACKOFF_MS * 2 ** attempt, PUBLISH_MAX_BACKOFF_MS);
    await sleep(result.retryAfterMs !== undefined ? Math.min(result.retryAfterMs, PUBLISH_MAX_RETRY_AFTER_MS) : backoff);
  }
}
