import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addWatch,
  claimPending,
  confirmPending,
  listRecords,
  mutateRecord,
  peekPending,
  readRecord,
  recordPostedComments,
  removeWatch,
  type PrKey,
} from '../store.js';
import type { PrWatchEvent } from '../transitions.js';

const event = (summary: string): PrWatchEvent => ({ kind: 'ci_failure', key: summary, summary });
const pr = (number = 12): PrKey => ({ host: 'github.com', owner: 'acme', repo: 'app', number });
const url = (number = 12): string => `https://github.com/acme/app/pull/${number}`;

describe('pr-watch store', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pr-watch-store-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('gives up on a stale lock that cannot be removed instead of spinning', () => {
    const input = { ...pr(), url: 'https://github.com/acme/app/pull/12', cwd: root, nowMs: 1 };
    addWatch(input, root);
    const lock = join(root, `${readdirSync(root).find((name) => name.endsWith('.json'))}.lock`);
    mkdirSync(lock);
    utimesSync(lock, new Date(0), new Date(0));
    expect(() => addWatch(input, root)).toThrow('pr-watch record is locked');
  }, 60_000);

  it('lists the records while a wake waiter file is half written', () => {
    addWatch({ ...pr(), url: 'https://github.com/acme/app/pull/12', cwd: root, nowMs: 1 }, root);
    writeFileSync(join(root, 'waiter-s1.json'), '{"pid":');
    expect(listRecords(root).map((record) => record.number)).toEqual([12]);
  });

  it('stores one JSON file per PR under <host>__<owner>__<repo>__<number>.json', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    const file = join(root, 'github.com__acme__app__12.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      host: 'github.com',
      number: 12,
      binding: { cwd: '/w/app' },
      pending: [],
      delivered: [],
      postedCommentIds: [],
    });
  });

  it('keeps the same PR number on two hosts apart', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    addWatch({ ...pr(), host: 'ghe.example.com', url: 'https://ghe.example.com/acme/app/pull/12', cwd: '/w/app', nowMs: 2 }, root);
    expect(listRecords(root).map((r) => r.host)).toEqual(['github.com', 'ghe.example.com']);
  });

  it('keeps the binding of an existing watch and removes it on request', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', sessionId: 's1', nowMs: 1 }, root);
    addWatch({ ...pr(), url: url(), cwd: '/w/app', sessionId: 's2', nowMs: 2 }, root);
    expect(readRecord(pr(), root)?.binding.sessionId).toBe('s2');
    expect(listRecords(root)).toHaveLength(1);
    expect(removeWatch(pr(), root)).toBe(true);
    expect(listRecords(root)).toEqual([]);
  });

  it('a closed watch resumes on add with its end state and memory cleared', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    mutateRecord(pr(), (rec) => {
      rec.lastState = 'CLOSED';
      rec.ciFiredHead = 'aaa111';
      rec.conflicting = true;
    }, root);
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 2 }, root);
    const record = readRecord(pr(), root);
    expect(record?.lastState).toBeUndefined();
    expect(record?.ciFiredHead).toBeUndefined();
    expect(record?.conflicting).toBeUndefined();
  });

  it('ignores the wake waiter file that shares the directory', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    writeFileSync(join(root, 'waiter-s1.json'), JSON.stringify({ pid: 1, startMs: 1, lastWakeMs: 0 }));
    expect(listRecords(root).map((r) => r.number)).toEqual([12]);
    expect(claimPending('/w/app', 's1', root)).toEqual([]);
  });

  it('moves pending events to delivered exactly once', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    mutateRecord(pr(), (rec) => { rec.pending.push(event('PR #12 ci_failure: build')); }, root);
    expect(claimPending('/w/app', 's1', root).map((e) => e.summary)).toEqual(['PR #12 ci_failure: build']);
    expect(claimPending('/w/app', 's1', root)).toEqual([]);
    expect(readRecord(pr(), root)?.delivered).toHaveLength(1);
  });

  it('takes only whole events that fit the byte budget and leaves the rest pending', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    mutateRecord(pr(), (rec) => { rec.pending.push(event('aaaa'), event('bbbbbbbb'), event('cc')); }, root);
    expect(claimPending('/w/app', 's1', root, 6).map((e) => e.summary)).toEqual(['aaaa']);
    expect(readRecord(pr(), root)?.pending.map((e) => e.summary)).toEqual(['bbbbbbbb', 'cc']);
    expect(claimPending('/w/app', 's1', root, 100).map((e) => e.summary)).toEqual(['bbbbbbbb', 'cc']);
  });

  it('shortens an event that alone exceeds the budget, with a marker, so the queue moves on', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    mutateRecord(pr(), (rec) => { rec.pending.push(event('x'.repeat(500)), event('next')); }, root);
    const [first] = claimPending('/w/app', 's1', root, 200);
    expect(Buffer.byteLength(first.summary)).toBeLessThanOrEqual(200);
    expect(first.summary).toContain('event shortened to fit the delivery limit');
    expect(claimPending('/w/app', 's1', root, 200).map((e) => e.summary)).toEqual(['next']);
  });

  it('shortens only when nothing else was taken: a second PR with a small event keeps it pending', () => {
    addWatch({ ...pr(12), url: url(12), cwd: '/w/app', nowMs: 1 }, root);
    addWatch({ ...pr(13), url: url(13), cwd: '/w/app', nowMs: 2 }, root);
    mutateRecord(pr(12), (rec) => { rec.pending.push(event('a'.repeat(560))); }, root);
    mutateRecord(pr(13), (rec) => { rec.pending.push(event('b'.repeat(70))); }, root);
    expect(claimPending('/w/app', 's1', root, 600).map((e) => e.summary)).toEqual(['a'.repeat(560)]);
    expect(readRecord(pr(13), root)?.pending.map((e) => e.summary)).toEqual(['b'.repeat(70)]);
    expect(claimPending('/w/app', 's1', root, 600).map((e) => e.summary)).toEqual(['b'.repeat(70)]);
  });

  it('peeks the same events a claim would take, shortening an oversized first event', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    mutateRecord(pr(), (rec) => { rec.pending.push(event('x'.repeat(500))); }, root);
    const [item] = peekPending('/w/app', 's1', root, 200);
    expect(Buffer.byteLength(item.event.summary)).toBeLessThanOrEqual(200);
    expect(item.event.summary).toContain('event shortened to fit the delivery limit');
    expect(readRecord(pr(), root)?.pending).toHaveLength(1);
  });

  it('peeks without taking and confirms the peeked events by id', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    mutateRecord(pr(), (rec) => { rec.pending.push(event('one'), event('two')); }, root);
    const items = peekPending('/w/app', 's1', root);
    expect(items.map((item) => item.event.summary)).toEqual(['one', 'two']);
    expect(peekPending('/w/app', 's1', root)).toHaveLength(2);
    confirmPending([items[0].id], root);
    expect(peekPending('/w/app', 's1', root).map((item) => item.event.summary)).toEqual(['two']);
    expect(readRecord(pr(), root)?.delivered.map((e) => e.summary)).toEqual(['one']);
  });

  it('delivers only to the bound directory and, when bound, the bound session', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', sessionId: 's1', nowMs: 1 }, root);
    mutateRecord(pr(), (rec) => { rec.pending.push(event('PR #12 x')); }, root);
    expect(claimPending('/w/other', 's1', root)).toEqual([]);
    expect(claimPending('/w/app', 's2', root)).toEqual([]);
    expect(claimPending('/w/app', 's1', root)).toHaveLength(1);
  });

  it('records comment ids from gh output so the session can skip its own comments', () => {
    addWatch({ ...pr(), url: url(), cwd: '/w/app', nowMs: 1 }, root);
    const out = 'https://github.com/acme/app/pull/12#issuecomment-901\nhttps://github.com/acme/app/pull/12#discussion_r77';
    expect(recordPostedComments(out, root)).toBe(2);
    expect(readRecord(pr(), root)?.postedCommentIds).toEqual(['issuecomment-901', 'discussion_r77']);
    expect(recordPostedComments(out, root)).toBe(0);
  });
});
