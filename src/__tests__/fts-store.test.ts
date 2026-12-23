/**
 * The shared FTS5 store (scripts/lib/fts-store.mjs): the index file lives under the state root, search ranks chunks from
 * the porter and trigram tables, the source filter and the sort work, fetch returns slices and matching lines, a damaged
 * index file is moved aside, two processes write without losing rows, and retention drops only the expired sources.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { add, closeStore, fetch, openStore as openStoreFile, pruneFtsStores, search } from '../../scripts/lib/fts-store.mjs';

// Every store opened by a test is closed before its state root is removed (Windows keeps open files locked).
type OpenOptions = Parameters<typeof openStoreFile>[1];
const openedStores: Array<NonNullable<ReturnType<typeof openStoreFile>>> = [];
const openStore = (name: string, options: OpenOptions) => {
  const store = openStoreFile(name, options);
  if (store) openedStores.push(store);
  return store;
};

const MODULE_URL = pathToFileURL(fileURLToPath(new URL('../../scripts/lib/fts-store.mjs', import.meta.url))).href;
const DAY_MS = 24 * 60 * 60 * 1000;

const tempDirs: string[] = [];
const makeStateRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), 'omc-fts-'));
  tempDirs.push(dir);
  return dir;
};
const indexFile = (stateRoot: string, name: string) => join(stateRoot, 'state', 'fts', `${name}.db`);

afterEach(() => {
  vi.useRealTimers();
  for (const store of openedStores.splice(0)) closeStore(store);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const LOG_TEXT = [
  'npm test starts',
  'connect error on the queue',
  'ECONNREFUSED 5432 while opening the pool',
  'retry 1 of 3',
  'giving up',
].join('\n');

const GREP_TEXT = [
  'src/queue.ts:12: const error = new Error("queue")',
  'src/pool.ts:40: throw error',
  'src/pool.ts:41: return error',
].join('\n');

const JSON_TEXT = JSON.stringify({ status: 'error', code: 503, detail: 'upstream unavailable' }, null, 2);

describe('fts-store: engine', () => {
  it('the built better-sqlite3 has FTS5 compiled in', () => {
    const db = new Database(':memory:');
    const rows = db.pragma('compile_options') as Array<{ compile_options: string }>;
    const options = rows.map((row) => row.compile_options);
    db.close();
    expect(options, 'better-sqlite3 is built without ENABLE_FTS5; run `npm rebuild better-sqlite3`').toContain('ENABLE_FTS5');
  });

  it('creates the index under <state root>/state/fts with user_version 1', () => {
    const stateRoot = makeStateRoot();
    const store = openStore('output', { stateRoot, retentionDays: 7 });
    expect(store).not.toBeNull();
    expect(existsSync(indexFile(stateRoot, 'output'))).toBe(true);
    const db = new Database(indexFile(stateRoot, 'output'), { readonly: true });
    expect(db.pragma('user_version', { simple: true })).toBe(1);
    db.close();
  });

  it('rejects an index name that is not a plain name', () => {
    expect(() => openStore('../escape', { stateRoot: makeStateRoot(), retentionDays: null })).toThrow(TypeError);
  });
});

describe('fts-store: output index', () => {
  const setup = () => {
    const stateRoot = makeStateRoot();
    const store = openStore('output', { stateRoot, retentionDays: 7 });
    if (!store) throw new Error('index unavailable');
    const log = add(store, { sourceKey: 'log-1', kind: 'run:npm-test', tool: 'Bash', text: LOG_TEXT });
    const grep = add(store, { sourceKey: 'grep-1', kind: 'tool:Grep', tool: 'Grep', text: GREP_TEXT });
    const json = add(store, { sourceKey: 'json-1', kind: 'tool:WebFetch', tool: 'WebFetch', text: JSON_TEXT });
    return { stateRoot, store, sha: { log: log?.sha, grep: grep?.sha, json: json?.sha } };
  };

  it('ranks the log chunk first for the error query and returns its sha and kind', () => {
    const { store, sha } = setup();
    const [first] = search(store!, 'ECONNREFUSED 5432');
    expect(first?.sha).toBe(sha.log);
    expect(first?.kind).toBe('run:npm-test');
    expect(first?.text).toContain('ECONNREFUSED 5432');
  });

  it('the source filter keeps only the sources of that kind', () => {
    const { store } = setup();
    const hits = search(store!, 'error', { source: 'run:' });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => hit.kind.startsWith('run:'))).toBe(true);
    const all = new Set(search(store!, 'error').map((hit) => hit.kind));
    expect(all).toEqual(new Set(['run:npm-test', 'tool:Grep', 'tool:WebFetch']));
  });

  it('sort recent returns the newest source first', () => {
    const stateRoot = makeStateRoot();
    const store = openStore('output', { stateRoot, retentionDays: 7 })!;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    add(store, { sourceKey: 'old', kind: 'tool:Bash', text: 'shared term old' });
    vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
    add(store, { sourceKey: 'new', kind: 'tool:Bash', text: 'shared term new' });
    vi.useRealTimers();
    const hits = search(store, 'shared', { sort: 'recent' });
    expect(hits.map((hit) => hit.text)).toEqual(['shared term new', 'shared term old']);
  });

  it('search with an empty query returns no hits', () => {
    const { store } = setup();
    expect(search(store!, '   ')).toEqual([]);
  });

  it('fetch returns character slices with next_offset until the text ends', () => {
    const { store, sha } = setup();
    let offset: number | null = 0;
    let rebuilt = '';
    let totalLines = 0;
    while (offset !== null) {
      const part = fetch(store!, sha.log!, { offset, limit: 40 });
      expect(part).not.toBeNull();
      rebuilt += part!.text;
      totalLines = part!.total_lines;
      offset = part!.next_offset;
    }
    expect(rebuilt).toBe(LOG_TEXT);
    expect(totalLines).toBe(LOG_TEXT.split('\n').length);
  });

  it('fetch with a pattern returns the matching lines with numbers and context', () => {
    const { store, sha } = setup();
    const part = fetch(store!, sha.log!, { pattern: 'ECONNREFUSED', context_lines: 1 });
    expect(part?.text).toBe('2: connect error on the queue\n3: ECONNREFUSED 5432 while opening the pool\n4: retry 1 of 3');
    expect(part?.next_offset).toBeNull();
  });

  it('fetch returns null for an unknown sha and rejects a malformed one', () => {
    const { store } = setup();
    expect(fetch(store!, 'ffffffffffff')).toBeNull();
    expect(() => fetch(store!, 'not-a-sha')).toThrow(TypeError);
  });

  it('a repeated sourceKey keeps the first row', () => {
    const { store } = setup();
    const again = add(store!, { sourceKey: 'log-1', kind: 'run:npm-test', text: 'different text' });
    expect(again?.added).toBe(false);
    expect(search(store!, 'different')).toEqual([]);
  });

  it('a repeated sourceKey refreshes created, so sort recent puts it first, and its chunks are indexed once', () => {
    const stateRoot = makeStateRoot();
    const store = openStore('output', { stateRoot, retentionDays: 7 })!;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    add(store, { sourceKey: 'readme-a', kind: 'doc:readme', text: 'shared term version a' });
    vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
    add(store, { sourceKey: 'readme-b', kind: 'doc:readme', text: 'shared term version b' });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    const again = add(store, { sourceKey: 'readme-a', kind: 'doc:readme', text: 'shared term version a' });
    vi.useRealTimers();
    expect(again?.added).toBe(false);
    const hits = search(store, 'shared', { sort: 'recent' });
    expect(hits.map((hit) => hit.text)).toEqual(['shared term version a', 'shared term version b']);
    expect(hits[0]?.created).toBe(Date.parse('2026-12-03T00:00:00Z'));
  });

  it('a repeated sourceKey never moves created back when the clock is earlier', () => {
    const stateRoot = makeStateRoot();
    const store = openStore('output', { stateRoot, retentionDays: 7 })!;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
    add(store, { sourceKey: 'readme-a', kind: 'doc:readme', text: 'shared term version a' });
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    add(store, { sourceKey: 'readme-a', kind: 'doc:readme', text: 'shared term version a' });
    vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
    add(store, { sourceKey: 'readme-b', kind: 'doc:readme', text: 'shared term version b' });
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    add(store, { sourceKey: 'readme-a', kind: 'doc:readme', text: 'shared term version a' });
    vi.useRealTimers();
    const hits = search(store, 'shared', { sort: 'recent' });
    expect(hits.map((hit) => hit.text)).toEqual(['shared term version a', 'shared term version b']);
    expect(hits[0]?.created).toBe(Date.parse('2026-12-03T00:00:00Z'));
  });

  it('rejects a kind without a tool:, run: or doc: prefix', () => {
    const { store } = setup();
    expect(() => add(store!, { sourceKey: 'bad', kind: 'other:x', text: 'x' })).toThrow(TypeError);
  });

  it('a single line longer than a chunk is split, and a term in its tail is still found', () => {
    const stateRoot = makeStateRoot();
    const store = openStore('output', { stateRoot, retentionDays: null })!;
    const added = add(store, { sourceKey: 'minified', kind: 'doc:bundle', text: `${'longword '.repeat(10000)}needle-777` });
    const hits = search(store, 'needle');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sha).toBe(added?.sha);
    expect(hits[0]?.text.length).toBeLessThan(4096);
  });

  it('a long text is split into chunks and a term in its last part is still found', () => {
    const stateRoot = makeStateRoot();
    const store = openStore('output', { stateRoot, retentionDays: null })!;
    const lines = Array.from({ length: 5000 }, (_, i) => (i === 4500 ? 'needle-123 found here' : `filler line ${i}`));
    const text = lines.join('\n');
    const added = add(store, { sourceKey: 'long', kind: 'doc:readme', text });
    const hits = search(store, 'needle');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.sha).toBe(added?.sha);
    expect(hits[0]?.text.length).toBeLessThan(4096);
    expect(fetch(store, added!.sha)?.total_lines).toBe(5000);
  });
});

describe('fts-store: damaged index and concurrent writers', () => {
  it('a damaged index file is moved aside and a fresh index opens without throwing', () => {
    const stateRoot = makeStateRoot();
    mkdirSync(join(stateRoot, 'state', 'fts'), { recursive: true });
    writeFileSync(indexFile(stateRoot, 'output'), 'this is not a sqlite database');
    const store = openStore('output', { stateRoot, retentionDays: 7 });
    expect(store).not.toBeNull();
    expect(search(store!, 'anything')).toEqual([]);
    const moved = readdirSync(join(stateRoot, 'state', 'fts')).filter((name) => /^output\.db\.corrupt-\d+$/.test(name));
    expect(moved).toHaveLength(1);
    expect(readFileSync(join(stateRoot, 'state', 'fts', moved[0]!), 'utf8')).toBe('this is not a sqlite database');
  });

  it('two processes adding 200 sources each keep all 400 rows', async () => {
    const stateRoot = makeStateRoot();
    const worker = `
      const { openStore, add, closeStore } = await import(process.env.FTS_MODULE);
      const store = openStore('concurrent', { stateRoot: process.env.FTS_STATE_ROOT, retentionDays: null });
      for (let i = 0; i < 200; i++) {
        add(store, { sourceKey: process.env.FTS_TAG + '-' + i, kind: 'run:worker', text: process.env.FTS_TAG + ' line ' + i });
      }
      closeStore(store);
    `;
    const run = (tag: string) =>
      new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', worker], {
          env: { ...process.env, FTS_MODULE: MODULE_URL, FTS_STATE_ROOT: stateRoot, FTS_TAG: tag },
          stdio: ['ignore', 'ignore', 'inherit'],
        });
        child.on('exit', (code) => resolve(code));
      });
    const codes = await Promise.all([run('alpha'), run('beta')]);
    expect(codes).toEqual([0, 0]);
    const db = new Database(indexFile(stateRoot, 'concurrent'), { readonly: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM sources').get()).toEqual({ n: 400 });
    db.close();
  }, 60_000);

  it('a fresh index opened while another process holds its write lock waits for that lock', async () => {
    const stateRoot = makeStateRoot();
    mkdirSync(join(stateRoot, 'state', 'fts'), { recursive: true });
    const sqliteUrl = pathToFileURL(createRequire(import.meta.url).resolve('better-sqlite3')).href;
    const locker = `
      const { default: Database } = await import(process.env.FTS_SQLITE);
      const db = new Database(process.env.FTS_FILE);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\n');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 500);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', locker], {
      env: { ...process.env, FTS_SQLITE: sqliteUrl, FTS_FILE: indexFile(stateRoot, 'output') },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('exit', (code) => reject(new Error(`lock holder exited with ${code} before it locked the file`)));
    });
    const store = openStore('output', { stateRoot, retentionDays: 7 });
    expect(store).not.toBeNull();
    expect(await exited).toBe(0);
    const db = new Database(indexFile(stateRoot, 'output'), { readonly: true });
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    db.close();
  }, 60_000);
});

describe('fts-store: retention', () => {
  it('a reopen without retentionDays keeps the stored retention', () => {
    const stateRoot = makeStateRoot();
    openStore('output', { stateRoot, retentionDays: 7 });
    expect(openStore('output', { stateRoot })).not.toBeNull();

    const db = new Database(indexFile(stateRoot, 'output'), { readonly: true });
    expect(db.prepare("SELECT value FROM meta WHERE key = 'retention_days'").get()).toEqual({ value: '7' });
    db.close();
  });

  it('pruning drops the expired sources of a 7-day index and keeps those of an index without retention', () => {
    const stateRoot = makeStateRoot();
    const output = openStore('output', { stateRoot, retentionDays: 7 })!;
    const mem = openStore('mem', { stateRoot, retentionDays: null })!;
    const eightDaysAgo = Date.now() - 8 * DAY_MS;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(eightDaysAgo);
    add(output, { sourceKey: 'o', kind: 'tool:Bash', text: 'retained word' });
    add(mem, { sourceKey: 'm', kind: 'doc:note', text: 'retained word' });
    vi.useRealTimers();
    const removed = pruneFtsStores(stateRoot);
    expect(removed).toBe(1);
    expect(search(output, 'retained')).toEqual([]);
    expect(search(mem, 'retained')).toHaveLength(1);
  });

  it('a source added again survives the prune that its first add would have triggered', () => {
    const stateRoot = makeStateRoot();
    const output = openStore('output', { stateRoot, retentionDays: 7 })!;
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now - 8 * DAY_MS);
    add(output, { sourceKey: 'readme-a', kind: 'doc:readme', text: 'retained word' });
    vi.setSystemTime(now);
    const again = add(output, { sourceKey: 'readme-a', kind: 'doc:readme', text: 'retained word' });
    vi.useRealTimers();
    expect(again?.added).toBe(false);
    expect(pruneFtsStores(stateRoot, now)).toBe(0);
    expect(search(output, 'retained')).toHaveLength(1);
  });
});
