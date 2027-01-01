/**
 * Drains the publish queue into the sinks. Each sink runs its own loop over the entries that name it, oldest first. The entry files are
 * rewritten or removed only after every loop has finished, so two loops never edit one file.
 */
import { rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { checkOutwardEntry } from './guard.js';
import {
  listPublishQueue,
  publishQueueDir,
  publishExcludedBy,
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
  /** The entry may not leave from where it is held now: it stays queued, and the sink goes on with the other entries. */
  | { kind: 'hold'; reason: string }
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
  /** The environment of the queue location (see publishQueueDir) and of OMC_MEMORY_PUBLISH_EXCLUDE; process.env by default. */
  env?: NodeJS.ProcessEnv;
}

/** An entry a sink holds back, with the reason. The entry stays queued. */
export interface DrainHold {
  sink: PublishSinkName;
  key: string;
  reason: string;
}

export interface DrainReport {
  published: number;
  skipped: number;
  /** A sink that stopped, with the reason. Its entries stay queued. */
  stopped: Partial<Record<PublishSinkName, string>>;
  /** Entries held back by a sink, one by one. The other entries of that sink are still sent. */
  held: DrainHold[];
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether the exclude list holds back the entries of a project. A folder that is gone cannot be compared with the list, so it is held back too. */
function heldBack(project: string, env: NodeJS.ProcessEnv): boolean {
  return publishExcludedBy(project, env) !== undefined || (/[^,\s]/.test(env.OMC_MEMORY_PUBLISH_EXCLUDE ?? '') && !isDirectory(project));
}

/**
 * Publishes the queued entries with the given sinks. An entry leaves the queue once no sink still names it. Each attempt passes the entry
 * through checkOutwardEntry first. A refusal about the entry itself skips it with a reason, and the sink does not see it. A refusal about
 * the publisher's state (an off-record session, an unreadable store or rules file) stops the sink, and the entry stays queued. A sink's
 * hold (the security switch of a directory) keeps that entry queued and the sink goes on with the other entries; a later entry of the
 * same page waits behind a held one, so the page is never written out of queue order.
 */
export async function drainPublishQueue(project: string, sinks: PublishSink[], options: DrainOptions = {}): Promise<DrainReport> {
  const sleep = options.sleep ?? defaultSleep;
  const log = options.log ?? (line => console.error(line));
  const maxRetries = options.maxRetries ?? PUBLISH_MAX_RETRIES;
  const dir = publishQueueDir(project, options.env);
  const names = listPublishQueue(project, options.env);
  const entries = new Map<string, PublishEntry>();
  for (const name of names) {
    const entry = readPublishEntry(dir, name);
    if (entry) entries.set(name, entry);
    else {
      rmSync(join(dir, name), { force: true });
      log(`[memory-publish] removed an unreadable queue file ${name}`);
    }
  }

  const report: DrainReport = { published: 0, skipped: 0, stopped: {}, held: [] };
  // outcome[sink][name]: 'done' or 'skip' once the sink is finished with the entry.
  const outcomes = new Map<PublishSinkName, Map<string, 'done' | 'skip'>>();

  await Promise.all(sinks.map(async sink => {
    const finished = new Map<string, 'done' | 'skip'>();
    outcomes.set(sink.name, finished);
    // Pages whose entry this sink holds: a later entry of such a page waits behind it.
    const heldPages = new Set<string>();
    for (const [name, entry] of entries) {
      if (!entry.sinks.includes(sink.name)) continue;
      if (heldPages.has(entry.key)) {
        const reason = `an earlier entry of ${entry.key} is held`;
        report.held.push({ sink: sink.name, key: entry.key, reason });
        log(`[memory-publish] ${sink.name} held ${entry.key}: ${reason}; it stays queued`);
        continue;
      }
      const progress: PublishProgress = patch => {
        Object.assign(entry, patch);
        atomicWriteFileSync(join(dir, name), `${JSON.stringify(entry)}\n`);
      };
      const outcome = await publishWithRetry(project, sink, entry, maxRetries, sleep, log, progress, options.env ?? process.env);
      if (outcome.kind === 'held') continue;
      if (outcome.kind === 'stop') {
        report.stopped[sink.name] = outcome.reason;
        log(`[memory-publish] ${sink.name} stopped: ${outcome.reason}; the remaining entries stay queued`);
        return;
      }
      if (outcome.kind === 'hold') {
        heldPages.add(entry.key);
        report.held.push({ sink: sink.name, key: entry.key, reason: outcome.reason });
        log(`[memory-publish] ${sink.name} held ${entry.key}: ${outcome.reason}; it stays queued`);
        continue;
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
  env: NodeJS.ProcessEnv,
): Promise<{ kind: 'done' } | { kind: 'skip' } | { kind: 'held' } | { kind: 'hold'; reason: string } | { kind: 'stop'; reason: string }> {
  for (let attempt = 0; ; attempt++) {
    // Repositories of one workspace share a queue: an entry of an excluded one stays in it, whichever of them starts the drain.
    if (heldBack(entry.project, env)) return { kind: 'held' };
    // Asked again on every attempt: a session switched off-record or a store that stops reading while the drain runs holds the sink from
    // its next attempt on, and a source switched off-record skips the entry from then on.
    const check = checkOutwardEntry(project, entry);
    if ('refusal' in check) {
      if (check.refusal.kind === 'transient') return { kind: 'stop', reason: check.refusal.reason };
      log(`[memory-publish] ${sink.name} skipped ${entry.key}: ${check.refusal.reason}`);
      if (sink.name === 'notion' && entry.notionPage !== undefined) {
        // The page was not finished: 'pending' means its create call was in flight, so the page under the key may exist in Notion.
        log(`[memory-publish] notion left the page of ${entry.key} unfinished: ${entry.notionPage}`);
      }
      return { kind: 'skip' };
    }
    const result: PublishResult = await sink.publish(check.entry, progress);
    if (result.kind === 'done') return { kind: 'done' };
    if (result.kind === 'stop') return { kind: 'stop', reason: result.reason };
    if (result.kind === 'hold') return { kind: 'hold', reason: result.reason };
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
