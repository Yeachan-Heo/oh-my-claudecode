import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addWatch,
  claimPending,
  listRecords,
  mutateRecord,
  readRecord,
  recordPostedComments,
  removeWatch,
} from '../store.js';
import type { PrWatchEvent } from '../transitions.js';

const event = (summary: string): PrWatchEvent => ({ kind: 'ci_failure', key: summary, summary });

describe('pr-watch store', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-watch-store-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('stores one JSON file per PR under <owner>__<repo>__<number>.json', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'https://github.com/acme/app/pull/12', cwd: '/w/app', nowMs: 1 }, root);
    const file = join(root, 'acme__app__12.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      number: 12,
      binding: { cwd: '/w/app' },
      pending: [],
      delivered: [],
      postedCommentIds: [],
    });
  });

  it('keeps the binding of an existing watch and removes it on request', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', sessionId: 's1', nowMs: 1 }, root);
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', sessionId: 's2', nowMs: 2 }, root);
    expect(readRecord('acme', 'app', 12, root)?.binding.sessionId).toBe('s2');
    expect(listRecords(root)).toHaveLength(1);
    expect(removeWatch('acme', 'app', 12, root)).toBe(true);
    expect(listRecords(root)).toEqual([]);
  });

  it('lists the records when a waiter file is empty or half-written', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', nowMs: 1 }, root);
    writeFileSync(join(root, 'waiter-s1.json'), '');
    writeFileSync(join(root, 'waiter-s2.json'), '{"pid":');
    expect(listRecords(root).map((r) => r.number)).toEqual([12]);
    expect(claimPending('/w/app', 's1', root)).toEqual([]);
  });

  it('ignores the wake waiter file that shares the directory', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', nowMs: 1 }, root);
    writeFileSync(join(root, 'waiter-s1.json'), JSON.stringify({ pid: 1, startMs: 1, lastWakeMs: 0 }));
    expect(listRecords(root).map((r) => r.number)).toEqual([12]);
    expect(claimPending('/w/app', 's1', root)).toEqual([]);
  });

  it('moves pending events to delivered exactly once', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', nowMs: 1 }, root);
    mutateRecord('acme', 'app', 12, (rec) => { rec.pending.push(event('PR #12 ci_failure: build')); }, root);
    expect(claimPending('/w/app', 's1', root).map((e) => e.summary)).toEqual(['PR #12 ci_failure: build']);
    expect(claimPending('/w/app', 's1', root)).toEqual([]);
    expect(readRecord('acme', 'app', 12, root)?.delivered).toHaveLength(1);
  });

  it('takes events while they fit the byte limit, and leaves the rest pending in order', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', nowMs: 1 }, root);
    const summaries = ['a'.repeat(250), 'b'.repeat(250), 'c'.repeat(250)];
    mutateRecord('acme', 'app', 12, (rec) => { rec.pending.push(...summaries.map((summary) => event(summary))); }, root);
    expect(claimPending('/w/app', 's1', root, { maxBytes: 600 }).map((e) => e.summary)).toEqual(summaries.slice(0, 2));
    expect(readRecord('acme', 'app', 12, root)?.pending.map((e) => e.summary)).toEqual([summaries[2]]);
    expect(claimPending('/w/app', 's1', root, { maxBytes: 600 }).map((e) => e.summary)).toEqual([summaries[2]]);
  });

  it('takes the first event even when it is longer than the limit, so the queue moves on', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', nowMs: 1 }, root);
    const long = 'd'.repeat(1000);
    mutateRecord('acme', 'app', 12, (rec) => { rec.pending.push(event(long), event('next')); }, root);
    expect(claimPending('/w/app', 's1', root, { maxBytes: 600 }).map((e) => e.summary)).toEqual([long]);
    expect(claimPending('/w/app', 's1', root, { maxBytes: 600 }).map((e) => e.summary)).toEqual(['next']);
  });

  it('delivers only to the bound directory and, when bound, the bound session', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', sessionId: 's1', nowMs: 1 }, root);
    mutateRecord('acme', 'app', 12, (rec) => { rec.pending.push(event('PR #12 x')); }, root);
    expect(claimPending('/w/other', 's1', root)).toEqual([]);
    expect(claimPending('/w/app', 's2', root)).toEqual([]);
    expect(claimPending('/w/app', 's1', root)).toHaveLength(1);
  });

  it('records comment ids from gh output so the session can skip its own comments', () => {
    addWatch({ owner: 'acme', repo: 'app', number: 12, url: 'u', cwd: '/w/app', nowMs: 1 }, root);
    const out = 'https://github.com/acme/app/pull/12#issuecomment-901\nhttps://github.com/acme/app/pull/12#discussion_r77';
    expect(recordPostedComments(out, root)).toBe(2);
    expect(readRecord('acme', 'app', 12, root)?.postedCommentIds).toEqual(['issuecomment-901', 'discussion_r77']);
    expect(recordPostedComments(out, root)).toBe(0);
  });
});
