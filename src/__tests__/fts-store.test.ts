/**
 * The shared FTS5 store (scripts/lib/fts-store.mjs): the index file lives under the state root, search ranks chunks from
 * the porter and trigram tables, the source filter and the sort work, fetch returns slices and matching lines, a damaged
 * index file is moved aside, two processes write without losing rows, and retention drops only the expired sources.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  add,
  closeStore,
  fetch,
  getMeta,
  getRow,
  neighbors,
  openStore as openStoreFile,
  pruneFtsStores,
  search,
  setMeta,
  upsert,
} from '../../scripts/lib/fts-store.mjs';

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

  it('creates the index under <state root>/state/fts with user_version 2', () => {
    const stateRoot = makeStateRoot();
    const store = openStore('output', { stateRoot, retentionDays: 7 });
    expect(store).not.toBeNull();
    expect(existsSync(indexFile(stateRoot, 'output'))).toBe(true);
    const db = new Database(indexFile(stateRoot, 'output'), { readonly: true });
    expect(db.pragma('user_version', { simple: true })).toBe(2);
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

  it('opening a new index waits for a writer that holds the file before it is in WAL mode', async () => {
    const stateRoot = makeStateRoot();
    mkdirSync(join(stateRoot, 'state', 'fts'), { recursive: true });
    const holder = new Database(indexFile(stateRoot, 'held'));
    holder.exec('BEGIN IMMEDIATE');
    const worker = `
      const { openStore, closeStore } = await import(process.env.FTS_MODULE);
      process.stdout.write('opening');
      closeStore(openStore('held', { stateRoot: process.env.FTS_STATE_ROOT, retentionDays: null }));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker], {
      env: { ...process.env, FTS_MODULE: MODULE_URL, FTS_STATE_ROOT: stateRoot },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    child.stdout.once('data', () => setTimeout(() => {
      holder.exec('COMMIT');
      holder.close();
    }, 500));
    expect(await exit).toBe(0);
  }, 60_000);
  it('a fresh index opened while another process holds its write lock waits for that lock', async () => {
    const stateRoot = makeStateRoot();
    mkdirSync(join(stateRoot, 'state', 'fts'), { recursive: true });
    const sqliteUrl = pathToFileURL(createRequire(import.meta.url).resolve('better-sqlite3')).href;
    const locker = `
      const { default: Database } = await import(process.env.FTS_SQLITE);
      const db = new Database(process.env.FTS_FILE);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked');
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

describe('fts-store: retention through SessionStart', () => {
  it('the SessionStart hook purges the expired sources of an index and keeps those of an index without retention', () => {
    const directory = mkdtempSync(join(tmpdir(), 'omc-fts-session-start-'));
    const project = join(directory, 'project');
    const home = join(directory, 'home');
    const stateRoot = join(project, '.omc');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(join(stateRoot, 'state'), { recursive: true });
    mkdirSync(join(directory, 'plugin'), { recursive: true });
    try {
      const output = openStoreFile('output', { stateRoot, retentionDays: 7 })!;
      const mem = openStoreFile('mem', { stateRoot, retentionDays: null })!;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() - 8 * DAY_MS);
      add(output, { sourceKey: 'o', kind: 'tool:Bash', text: 'retained word' });
      add(mem, { sourceKey: 'm', kind: 'doc:note', text: 'retained word' });
      vi.useRealTimers();
      closeStore(output);
      closeStore(mem);

      execFileSync(process.execPath, [join(__dirname, '..', '..', 'scripts', 'session-start.mjs')], {
        input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'fts-retention-session', cwd: project }),
        encoding: 'utf-8',
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          CLAUDE_CONFIG_DIR: join(home, '.claude'),
          CLAUDE_PLUGIN_ROOT: join(directory, 'plugin'),
        },
      });

      const purged = openStoreFile('output', { stateRoot })!;
      const kept = openStoreFile('mem', { stateRoot })!;
      try {
        expect(search(purged, 'retained')).toEqual([]);
        expect(search(kept, 'retained')).toHaveLength(1);
      } finally {
        closeStore(purged);
        closeStore(kept);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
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

// The schema of a file made before the row columns (schema 1): the sources table has no ref, row_key or pos.
const SCHEMA_1 = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY,
  source_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  session TEXT,
  agent TEXT,
  tool TEXT,
  sha TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created INTEGER NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sources_sha ON sources (sha, created);
CREATE INDEX IF NOT EXISTS sources_created ON sources (created);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_porter USING fts5(text, source_id UNINDEXED, ord UNINDEXED, tokenize = 'porter unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_trigram USING fts5(text, source_id UNINDEXED, ord UNINDEXED, tokenize = 'trigram');
`;

describe('fts-store: schema 1 file', () => {
  it('adds the row columns to a file made before them, and keeps its sources searchable and upsertable', () => {
    const stateRoot = makeStateRoot();
    mkdirSync(join(stateRoot, 'state', 'fts'), { recursive: true });
    const old = new Database(indexFile(stateRoot, 'mem'));
    old.exec(SCHEMA_1);
    old.prepare(
      "INSERT INTO sources (source_key, kind, session, agent, tool, sha, bytes, created, body) VALUES ('run:legacy', 'run:bash', NULL, NULL, 'sandbox_run', 'aaaaaaaaaaaa', 6, 1000, 'legacy')",
    ).run();
    old.prepare("INSERT INTO chunks_porter (text, source_id, ord) VALUES ('legacy', 1, 0)").run();
    old.prepare("INSERT INTO chunks_trigram (text, source_id, ord) VALUES ('legacy', 1, 0)").run();
    old.pragma('user_version = 1');
    old.close();

    const store = openStore('mem', { stateRoot, retentionDays: null })!;
    expect(search(store, 'legacy').map((hit) => hit.sha)).toEqual(['aaaaaaaaaaaa']);
    expect(upsert(store, 'transcript', 'ref-a', [{ key: 'row1', pos: 1, text: 'fresh row', created: 1_000 }])).toEqual({ added: 1, removed: 0 });
    expect(getRow(store, 'row1')).toMatchObject({ key: 'row1', ref: 'ref-a', pos: 1, text: 'fresh row' });
    closeStore(store);

    // The upgrade is kept: a second open finds schema 2 and does not add the columns again.
    const reopened = openStore('mem', { stateRoot, retentionDays: null })!;
    expect(search(reopened, 'legacy').map((hit) => hit.sha)).toEqual(['aaaaaaaaaaaa']);
    expect(getRow(reopened, 'row1')).toMatchObject({ key: 'row1', ref: 'ref-a', pos: 1 });
    closeStore(reopened);
    const check = new Database(indexFile(stateRoot, 'mem'));
    expect(check.pragma('user_version', { simple: true })).toBe(2);
    check.close();
  });
});

describe('fts-store: row index (upsert)', () => {
  const rowsOf = (texts: string[]) =>
    texts.map((text, index) => ({ key: `row${index + 1}`, pos: index + 1, text, created: 1_000 + index }));

  it('stores rows by kind, ref and key, and reports them with their position and time', () => {
    const store = openStore('mem', { stateRoot: makeStateRoot(), retentionDays: null })!;
    expect(upsert(store, 'transcript', 'ref-a', rowsOf(['first row', 'second row']))).toEqual({ added: 2, removed: 0 });
    expect(getRow(store, 'row2')).toMatchObject({
      key: 'row2', kind: 'transcript', ref: 'ref-a', pos: 2, text: 'second row', created: 1_001, session: null,
    });
    expect(getRow(store, 'missing')).toBeNull();
    closeStore(store);
  });

  it('reports nothing added for identical rows, one added for a changed row, and one removed for a dropped row', () => {
    const store = openStore('mem', { stateRoot: makeStateRoot(), retentionDays: null })!;
    upsert(store, 'transcript', 'ref-a', rowsOf(['alpha entry', 'beta entry']));
    expect(upsert(store, 'transcript', 'ref-a', rowsOf(['alpha entry', 'beta entry']))).toEqual({ added: 0, removed: 0 });
    expect(upsert(store, 'transcript', 'ref-a', rowsOf(['alpha entry', 'gamma entry']))).toEqual({ added: 1, removed: 0 });
    expect(search(store, 'gamma')).toHaveLength(1);
    expect(search(store, 'beta')).toEqual([]);
    expect(upsert(store, 'transcript', 'ref-a', rowsOf(['alpha entry']))).toEqual({ added: 0, removed: 1 });
    expect(getRow(store, 'row2')).toBeNull();
    closeStore(store);
  });

  it('filters search by exact kind and by creation time', () => {
    const store = openStore('mem', { stateRoot: makeStateRoot(), retentionDays: null })!;
    upsert(store, 'transcript', 'ref-a', [{ key: 't1', pos: 1, text: 'shared token here', created: 1_000 }]);
    upsert(store, 'observation', 'obs-1', [{ key: 'o1', pos: 1, text: 'shared token observed', created: 2_000_000_000_000 }]);
    expect(search(store, 'shared').map((hit) => hit.kind).sort()).toEqual(['observation', 'transcript']);
    expect(search(store, 'shared', { kind: 'observation' }).map((hit) => hit.key)).toEqual(['o1']);
    expect(search(store, 'shared', { kind: 'transcript' }).map((hit) => hit.key)).toEqual(['t1']);
    expect(search(store, 'shared', { since: 1_500_000_000_000 }).map((hit) => hit.key)).toEqual(['o1']);
    closeStore(store);
  });

  it('returns the entries around a row of the same source, in position order', () => {
    const store = openStore('mem', { stateRoot: makeStateRoot(), retentionDays: null })!;
    upsert(store, 'transcript', 'ref-a', rowsOf(['one', 'two', 'three', 'four', 'five']));
    upsert(store, 'transcript', 'ref-b', [{ key: 'other', pos: 3, text: 'other source', created: 5 }]);
    expect(neighbors(store, 'row3', { before: 1, after: 1 })?.map((row) => row.text)).toEqual(['two', 'three', 'four']);
    expect(neighbors(store, 'row1', { before: 2, after: 0 })?.map((row) => row.text)).toEqual(['one']);
    expect(neighbors(store, 'missing', { before: 1, after: 1 })).toBeNull();
    closeStore(store);
  });

  it('keeps rows of an index without retention when the purge runs', () => {
    const stateRoot = makeStateRoot();
    const store = openStore('mem', { stateRoot, retentionDays: null })!;
    upsert(store, 'transcript', 'ref-old', [{ key: 'old1', pos: 1, text: 'old entry', created: Date.now() - 30 * DAY_MS }]);
    closeStore(store);
    expect(pruneFtsStores(stateRoot)).toBe(0);
    const again = openStore('mem', { stateRoot, retentionDays: null })!;
    expect(getRow(again, 'old1')?.text).toBe('old entry');
    closeStore(again);
  });

  it('rejects a bad kind, a duplicate row key and a negative position', () => {
    const store = openStore('mem', { stateRoot: makeStateRoot(), retentionDays: null })!;
    expect(() => upsert(store, 'Bad Kind', 'ref', [])).toThrow(TypeError);
    expect(() => upsert(store, 'transcript', 'ref', rowsOf(['a', 'b']).map((row) => ({ ...row, key: 'same' })))).toThrow(TypeError);
    expect(() => upsert(store, 'transcript', 'ref', [{ key: 'k', pos: -1, text: 'x', created: 1 }])).toThrow(TypeError);
    closeStore(store);
  });

  it('stores metadata values by key and overwrites them', () => {
    const store = openStore('mem', { stateRoot: makeStateRoot(), retentionDays: null })!;
    expect(getMeta(store, 'source:x')).toBeNull();
    setMeta(store, 'source:x', '1');
    setMeta(store, 'source:x', '2');
    expect(getMeta(store, 'source:x')).toBe('2');
    closeStore(store);
  });
});
