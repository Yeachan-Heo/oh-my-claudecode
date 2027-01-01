/**
 * The trigram index of memory pages (src/hooks/wiki/memory-trigram.ts) on better-sqlite3 and on node:sqlite: inflections,
 * one-letter typos, Arabic and Turkish folding, words too short to match, the CJK split, the any and all filter, ranking,
 * and an engine without the trigram tokenizer.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  insertTrigrams,
  MAX_QUERY_WORDS,
  MAX_SCORED_PAGES,
  searchTrigrams,
  type TrigramDatabase,
  type TrigramDoc,
  type TrigramFilter,
  type TrigramHit,
} from '../memory-trigram.js';

type Opened = TrigramDatabase & { close(): void };
interface NodeSqliteModule {
  DatabaseSync: new (path: string) => Opened;
}

function loadNodeSqlite(): NodeSqliteModule | null {
  try {
    return createRequire(import.meta.url)('node:sqlite') as NodeSqliteModule;
  } catch {
    return null;
  }
}

const nodeSqlite = loadNodeSqlite();

interface Engine {
  name: string;
  available: boolean;
  open(path: string): Opened;
}

const ENGINES: Engine[] = [
  { name: 'better-sqlite3', available: true, open: (path) => new Database(path) },
  {
    name: 'node:sqlite',
    available: nodeSqlite !== null,
    open: (path) => {
      if (!nodeSqlite) throw new Error('node:sqlite is not available in this Node.js');
      return new nodeSqlite.DatabaseSync(path);
    },
  },
];

const HOME_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
const savedEnv = new Map<string, string | undefined>(
  HOME_KEYS.map((key): [string, string | undefined] => [key, process.env[key]]),
);

let base = '';
const openedDatabases: Opened[] = [];
let openedCount = 0;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-trigram-')));
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.OMC_HOME = join(base, 'omc-home');
});

afterEach(() => {
  for (const db of openedDatabases.splice(0)) db.close();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

const openIndex = (engine: Engine, docs: TrigramDoc[]): Opened => {
  const db = engine.open(join(base, `index-${++openedCount}.db`));
  openedDatabases.push(db);
  expect(insertTrigrams(db, docs)).toEqual({ supported: true });
  return db;
};

const searchHits = (db: Opened, query: string, match: TrigramFilter['match'] = 'any', limit = 10): TrigramHit[] => {
  const result = searchTrigrams(db, query, { match }, limit);
  if (!result.supported) throw new Error(result.reason);
  return result.hits;
};

const keysOf = (hits: TrigramHit[]): string[] => hits.map((hit) => hit.key);

const DOCS: TrigramDoc[] = [
  { key: 'pl-kanapa', text: 'Kanapę kupiliśmy w sklepie' },
  { key: 'pl-odmiana', text: 'Odmiana czasownika w zasadzie' },
  { key: 'en-deploy', text: 'The deployed build runs on port 8080' },
  { key: 'ar-kitab', text: 'الْكِتَابُ الْجَدِيدُ' },
  { key: 'tr-calisma', text: 'Çalışmaları ofiste yapıyoruz' },
  { key: 'tr-istanbul', text: 'İstanbul ofisi' },
  { key: 'zh-ja', text: '東京の天気' },
];

// Distinct three-letter words: each has one trigram, the word itself, so a query of them has one trigram per word.
const longQueryWords = (): string[] => {
  const letters = 'bcdfghjk';
  return Array.from({ length: MAX_QUERY_WORDS * 3 + 4 }, (_, index) => {
    let word = '';
    let rest = index;
    for (let i = 0; i < 3; i++) {
      word = letters[rest % letters.length] + word;
      rest = Math.floor(rest / letters.length);
    }
    return word;
  });
};

// Wraps a connection and counts the rows the search reads back from the trigram table: one row is one page scored.
const countingDatabase = (db: Opened, counter: { rows: number }): TrigramDatabase => ({
  exec: (sql) => db.exec(sql),
  prepare: (sql) => {
    const statement = db.prepare(sql);
    return {
      run: (...params) => statement.run(...params),
      all: (...params) => {
        const rows = statement.all(...params);
        if (sql.includes('MATCH')) counter.rows += rows.length;
        return rows;
      },
    };
  },
});

describe('trigram index: the cost of a search', () => {
  it('scores at most MAX_SCORED_PAGES candidate pages and still returns the limit of hits', () => {
    const docs: TrigramDoc[] = Array.from({ length: MAX_SCORED_PAGES * 3 }, (_, index) => ({
      key: `page-${index}`,
      text: `kanapa numer ${index}`,
    }));
    const db = openIndex(ENGINES[0], docs);
    const counter = { rows: 0 };
    const result = searchTrigrams(countingDatabase(db, counter), 'kanapa', { match: 'any' }, 10);
    if (!result.supported) throw new Error(result.reason);
    expect(counter.rows).toBe(MAX_SCORED_PAGES);
    expect(result.hits).toHaveLength(10);
  });

  it('scores every candidate page of a small wiki', () => {
    const db = openIndex(ENGINES[0], [
      { key: 'first', text: 'kanapa numer 1' },
      { key: 'second', text: 'kanapa numer 2' },
      { key: 'other', text: 'nic innego' },
    ]);
    const counter = { rows: 0 };
    const result = searchTrigrams(countingDatabase(db, counter), 'kanapa', { match: 'any' }, 10);
    if (!result.supported) throw new Error(result.reason);
    expect(counter.rows).toBe(2);
    expect(keysOf(result.hits)).toEqual(['first', 'second']);
  });

  it('builds the candidate query from at most MAX_QUERY_WORDS words of a very long query', () => {
    const words = longQueryWords();
    const db = openIndex(ENGINES[0], [{ key: 'page', text: words.slice(0, 3).join(' ') }]);
    const matches: string[] = [];
    const recording: TrigramDatabase = {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        const statement = db.prepare(sql);
        return {
          run: (...params) => statement.run(...params),
          all: (...params) => {
            if (sql.includes('MATCH')) matches.push(String(params[0]));
            return statement.all(...params);
          },
        };
      },
    };
    const result = searchTrigrams(recording, words.join(' '), { match: 'any' }, 10);
    if (!result.supported) throw new Error(result.reason);
    expect(matches).toHaveLength(1);
    expect(matches[0].split(' OR ')).toHaveLength(MAX_QUERY_WORDS);
    expect(keysOf(result.hits)).toEqual(['page']);
  });

  it('all still requires a query word past the cap', () => {
    const words = longQueryWords();
    const db = openIndex(ENGINES[0], [
      { key: 'full', text: words.join(' ') },
      { key: 'missing-last', text: words.slice(0, -1).join(' ') },
    ]);
    expect(keysOf(searchHits(db, words.join(' '), 'all'))).toEqual(['full']);
  });
});

describe('trigram index: an engine without the trigram tokenizer', () => {
  it('reports the missing tokenizer as unsupported instead of throwing', () => {
    const db: TrigramDatabase = {
      exec() {
        throw new Error('unknown tokenizer: trigram');
      },
      prepare() {
        throw new Error('prepare must not run when the table cannot be created');
      },
    };
    const status = insertTrigrams(db, DOCS);
    expect(status.supported).toBe(false);
  });

  it('rethrows any other SQLite error', () => {
    const db: TrigramDatabase = {
      exec() {
        throw new Error('disk I/O error');
      },
      prepare() {
        throw new Error('unused');
      },
    };
    expect(() => insertTrigrams(db, DOCS)).toThrow('disk I/O error');
  });
});

for (const engine of ENGINES) {
  const suite = engine.available ? describe : describe.skip;
  suite(`trigram index on ${engine.name}`, () => {
    it('finds an inflected form: the query word is a fragment of the page token', () => {
      const db = openIndex(engine, DOCS);
      expect(keysOf(searchHits(db, 'deploy'))).toEqual(['en-deploy']);
      expect(keysOf(searchHits(db, 'kanapa'))).toEqual(['pl-kanapa']);
    });

    it('finds a page despite a one-letter typo in a longer word', () => {
      const db = openIndex(engine, DOCS);
      expect(keysOf(searchHits(db, 'odmianna'))).toEqual(['pl-odmiana']);
    });

    it('folds Arabic harakat and matches an inflected Arabic word', () => {
      const db = openIndex(engine, DOCS);
      expect(keysOf(searchHits(db, 'كِتَابٍ'))).toEqual(['ar-kitab']);
      expect(keysOf(searchHits(db, 'كتاب'))).toEqual(['ar-kitab']);
    });

    it('folds Turkish letters and matches a longer Turkish word', () => {
      const db = openIndex(engine, DOCS);
      expect(keysOf(searchHits(db, 'çalışma'))).toEqual(['tr-calisma']);
      expect(keysOf(searchHits(db, 'istanbul'))).toEqual(['tr-istanbul']);
    });

    it('returns nothing for a word shorter than three characters, so it does not flood the results', () => {
      const db = openIndex(engine, [
        { key: 'x', text: 'na kanapie' },
        { key: 'y', text: 'banan' },
      ]);
      expect(searchHits(db, 'na')).toEqual([]);
      expect(keysOf(searchHits(db, 'ban'))).toEqual(['y']);
    });

    it('keeps the CJK split of the index: trigram search matches no CJK text', () => {
      const db = openIndex(engine, DOCS);
      expect(searchHits(db, '東京の天気')).toEqual([]);
    });

    it('returns an empty list when no word matches', () => {
      const db = openIndex(engine, DOCS);
      expect(searchHits(db, 'zzzqqq')).toEqual([]);
    });

    it('any returns a page with one query word, all returns only a page with every query word', () => {
      const db = openIndex(engine, [
        { key: 'cat', text: 'Kot siedzi w domu' },
        { key: 'dog', text: 'Pies biega po parku' },
      ]);
      expect(keysOf(searchHits(db, 'kot pies', 'any'))).toEqual(['cat', 'dog']);
      expect(searchHits(db, 'kot pies', 'all')).toEqual([]);
      expect(keysOf(searchHits(db, 'kot domu', 'all'))).toEqual(['cat']);
    });

    it('ranks an exact fragment above a near match, and limit keeps the best', () => {
      const db = openIndex(engine, [
        { key: 'near', text: 'kanapka' },
        { key: 'exact', text: 'kanapa' },
      ]);
      expect(keysOf(searchHits(db, 'kanapa'))).toEqual(['exact', 'near']);
      expect(keysOf(searchHits(db, 'kanapa', 'any', 1))).toEqual(['exact']);
    });

    it('reports the missing trigram table as unsupported, and rejects a limit below one', () => {
      const db = engine.open(join(base, 'empty.db'));
      openedDatabases.push(db);
      expect(searchTrigrams(db, 'kanapa', { match: 'any' }, 5)).toEqual({
        supported: false,
        reason: expect.any(String),
      });
      expect(() => searchTrigrams(db, 'kanapa', { match: 'any' }, 0)).toThrow(TypeError);
    });
  });
}
