/**
 * readReverieDb on databases built with the schema of the reverie migrations (schema versions 1 to 5), on the engine of this
 * process and on node:sqlite. The files beside the database must keep their names and bytes through a read, including a WAL
 * database whose log has not been checkpointed and a database with a write still in progress.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadSqliteEngine } from '../../../../scripts/lib/sqlite-engine.mjs';
import { ReverieDbError, readReverieDb, rowDigest, rowKey, toUtcIso } from '../reverie-db.js';

type Writer = import('better-sqlite3').Database;

// The copies of the database are watched, so a test can refuse a copy with a file error, change the file after its copy, or keep the
// size and time of the file that the comparison reads. Every other call runs as it is.
const copies = vi.hoisted(() => ({
  frozen: null as null | { path: string; stat: import('node:fs').Stats },
  refused: null as null | { from: string; code: string },
  after: null as null | { from: string; run: () => void },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    copyFileSync: (from: import('node:fs').PathLike, to: import('node:fs').PathLike, mode?: number) => {
      const refused = copies.refused;
      if (refused !== null && String(from) === refused.from) {
        throw Object.assign(new Error(`${refused.code}: the copy is refused`), { code: refused.code });
      }
      actual.copyFileSync(from, to, mode);
      const after = copies.after;
      if (after !== null && String(from) === after.from) {
        copies.after = null;
        after.run();
      }
    },
    statSync: (path: import('node:fs').PathLike, options?: import('node:fs').StatSyncOptions) => {
      const frozen = copies.frozen;
      if (frozen !== null && String(path) === frozen.path) return frozen.stat;
      return actual.statSync(path, options);
    },
  };
});

const TEMP_VARS = ['TMPDIR', 'TMP', 'TEMP'] as const;

const BETTER_SQLITE3_FAILURE = 'OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE';
const NODE_SQLITE_AVAILABLE = Number(process.versions.node.split('.')[0]) >= 22;

// The schema of each reverie migration, copied from internal/db/schema.sql and internal/db/migrations.go.
const MIGRATION_1 = `
CREATE TABLE IF NOT EXISTS clusters (
  id TEXT PRIMARY KEY,
  summary TEXT,
  domain TEXT,
  meta_instr TEXT,
  item_count INTEGER DEFAULT 0,
  centroid BLOB,
  utility REAL DEFAULT 0.0,
  frequency REAL DEFAULT 0.0,
  turns_since INTEGER DEFAULT 0,
  last_access TEXT DEFAULT (datetime('now')),
  created_at  TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  cluster_id TEXT REFERENCES clusters(id),
  content TEXT NOT NULL,
  embedding BLOB,
  content_hash TEXT NOT NULL,
  subtype TEXT,
  source TEXT DEFAULT 'inferred',
  confidence REAL DEFAULT 1.0,
  valid_from TEXT DEFAULT (datetime('now')),
  superseded_by TEXT REFERENCES facts(id),
  created_at TEXT DEFAULT (datetime('now')),
  accessed_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_facts_cluster     ON facts(cluster_id);
CREATE INDEX IF NOT EXISTS idx_facts_hash        ON facts(content_hash);
CREATE INDEX IF NOT EXISTS idx_facts_superseded  ON facts(superseded_by);
CREATE INDEX IF NOT EXISTS idx_facts_subtype     ON facts(subtype);
CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  cluster_id TEXT REFERENCES clusters(id),
  situation TEXT,
  action TEXT,
  outcome TEXT,
  preemptive TEXT,
  embedding BLOB,
  content_hash TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  accessed_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_episodes_cluster ON episodes(cluster_id);
CREATE TABLE IF NOT EXISTS fact_episode_links (
  fact_id TEXT REFERENCES facts(id) ON DELETE CASCADE,
  episode_id TEXT REFERENCES episodes(id) ON DELETE CASCADE,
  link_type TEXT DEFAULT 'evidence',
  PRIMARY KEY (fact_id, episode_id)
);
CREATE TABLE IF NOT EXISTS embedding_cache (
  content_hash TEXT,
  model TEXT,
  embedding BLOB NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (content_hash, model)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  turn_counter INTEGER DEFAULT 0,
  working_memory TEXT DEFAULT '{}',
  updated_at TEXT DEFAULT (datetime('now'))
);`;

const MIGRATION_2 = `
ALTER TABLE facts    ADD COLUMN tags TEXT DEFAULT '[]';
ALTER TABLE episodes ADD COLUMN tags TEXT DEFAULT '[]';`;

const MIGRATION_3 = `
CREATE TABLE IF NOT EXISTS daily_stats (
  date         TEXT PRIMARY KEY,
  facts_in     INTEGER DEFAULT 0,
  facts_out    INTEGER DEFAULT 0,
  episodes_in  INTEGER DEFAULT 0,
  episodes_out INTEGER DEFAULT 0,
  supersedes   INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS decay_state (
  id        INTEGER PRIMARY KEY CHECK(id = 1),
  last_tick TEXT
);
INSERT OR IGNORE INTO decay_state (id, last_tick) VALUES (1, NULL);
CREATE TRIGGER IF NOT EXISTS trg_facts_insert
AFTER INSERT ON facts BEGIN
  INSERT INTO daily_stats(date, facts_in) VALUES (date('now'), 1)
  ON CONFLICT(date) DO UPDATE SET facts_in = facts_in + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_facts_delete
AFTER DELETE ON facts BEGIN
  INSERT INTO daily_stats(date, facts_out) VALUES (date('now'), 1)
  ON CONFLICT(date) DO UPDATE SET facts_out = facts_out + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_facts_supersede
AFTER UPDATE OF superseded_by ON facts
WHEN NEW.superseded_by IS NOT NULL AND OLD.superseded_by IS NULL BEGIN
  INSERT INTO daily_stats(date, supersedes) VALUES (date('now'), 1)
  ON CONFLICT(date) DO UPDATE SET supersedes = supersedes + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_episodes_insert
AFTER INSERT ON episodes BEGIN
  INSERT INTO daily_stats(date, episodes_in) VALUES (date('now'), 1)
  ON CONFLICT(date) DO UPDATE SET episodes_in = episodes_in + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_episodes_delete
AFTER DELETE ON episodes BEGIN
  INSERT INTO daily_stats(date, episodes_out) VALUES (date('now'), 1)
  ON CONFLICT(date) DO UPDATE SET episodes_out = episodes_out + 1;
END;
INSERT OR IGNORE INTO daily_stats(date, facts_in)
SELECT date(created_at), COUNT(*) FROM facts
GROUP BY date(created_at);
INSERT INTO daily_stats(date, episodes_in)
SELECT date(created_at), COUNT(*) FROM episodes
GROUP BY date(created_at)
ON CONFLICT(date) DO UPDATE SET episodes_in = episodes_in + excluded.episodes_in;`;

const MIGRATION_4 = `
ALTER TABLE sessions ADD COLUMN project_hint TEXT DEFAULT '';
ALTER TABLE sessions ADD COLUMN tags TEXT DEFAULT '[]';
ALTER TABLE sessions ADD COLUMN created_at TEXT DEFAULT (datetime('now'));
ALTER TABLE sessions ADD COLUMN closed_at TEXT;
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);`;

const MIGRATION_5 = `
CREATE TABLE memory_edges (
  src_id      TEXT NOT NULL,
  dst_id      TEXT NOT NULL,
  edge_type   TEXT NOT NULL,
  weight      REAL DEFAULT 1.0,
  created_at  TEXT,
  PRIMARY KEY (src_id, dst_id, edge_type)
);
CREATE INDEX idx_edges_src ON memory_edges(src_id);
CREATE INDEX idx_edges_dst ON memory_edges(dst_id);
CREATE TABLE entities (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  embedding    BLOB,
  utility      REAL DEFAULT 0.5,
  frequency    REAL DEFAULT 0.5,
  turns_since  INTEGER DEFAULT 0,
  retention    REAL DEFAULT 1.0,
  last_access  TEXT,
  created_at   TEXT,
  UNIQUE(name, entity_type)
);
CREATE TABLE entity_mentions (
  memory_id  TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  role       TEXT,
  PRIMARY KEY (memory_id, entity_id)
);
INSERT INTO memory_edges (src_id, dst_id, edge_type, created_at)
SELECT fact_id, episode_id, COALESCE(link_type, 'evidence'), datetime('now')
FROM fact_episode_links;
DROP TABLE fact_episode_links;`;

const MIGRATIONS: readonly { version: number; name: string; sql: string }[] = [
  { version: 1, name: 'initial_schema', sql: MIGRATION_1 },
  { version: 2, name: 'add_tags_columns', sql: MIGRATION_2 },
  { version: 3, name: 'observability_tables', sql: MIGRATION_3 },
  { version: 4, name: 'session_metadata', sql: MIGRATION_4 },
  { version: 5, name: 'knowledge_graph', sql: MIGRATION_5 },
];

const SCHEMA_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`;

// Invented rows for a schema 5 database. Fact ids and chains:
//   fact-a -> fact-b -> fact-c (a replacement chain), fact-d -> fact-gone (broken), fact-e <-> fact-f (a loop).
const SEED_V5 = `
INSERT INTO clusters (id, summary, domain, item_count, centroid, created_at)
VALUES ('cluster-1', 'Test cluster', 'test', 3, X'00', '2026-12-01 08:00:00');
INSERT INTO facts (id, cluster_id, content, embedding, content_hash, subtype, source, confidence, valid_from, superseded_by, created_at, accessed_at, tags) VALUES
('fact-a', 'cluster-1', 'Zażółć gęślą jaźń', X'0102', 'hash-a', 'user', 'explicit', 0.9, '2026-12-30 10:00:00', 'fact-b', '2026-12-30 10:00:00', '2026-12-31 09:00:00', '["język","polski"]'),
('fact-b', 'cluster-1', '猫はここにいる', NULL, 'hash-b', 'reference', 'inferred', 0.5, '2027-01-01T08:30:00Z', 'fact-c', '2027-01-01T09:30:00+01:00', '2027-01-01 08:00:00', '[]'),
('fact-c', 'cluster-1', 'Tea at 18:00', NULL, 'hash-c', 'project', NULL, NULL, '2027-01-01 08:00:00', NULL, '2027-01-01 08:00:00', NULL, '["ops"]'),
('fact-d', 'cluster-1', 'Broken link', NULL, 'hash-d', NULL, 'inferred', 1.0, '2026-12-29 12:00:00', 'fact-gone', '2026-12-29 12:00:00', NULL, NULL),
('fact-e', 'cluster-1', 'Loop one', NULL, 'hash-e', NULL, 'inferred', 1.0, '2026-12-28 12:00:00', 'fact-f', '2026-12-28 12:00:00', NULL, '[]'),
('fact-f', 'cluster-1', 'Loop two', NULL, 'hash-f', NULL, 'inferred', 1.0, '2026-12-28 13:00:00', 'fact-e', '2026-12-28 13:00:00', NULL, '[]'),
('fact-bad-date', 'cluster-1', 'Bad date', NULL, 'hash-bad-date', NULL, 'inferred', 1.0, 'yesterday', NULL, '2026-12-27 12:00:00', NULL, '[]'),
('fact-bad-tags', 'cluster-1', 'Bad tags', NULL, 'hash-bad-tags', NULL, 'inferred', 1.0, '2026-12-27 12:00:00', NULL, '2026-12-27 12:00:00', NULL, '{"not":"array"}');
INSERT INTO episodes (id, cluster_id, situation, action, outcome, preemptive, embedding, content_hash, created_at, accessed_at, tags) VALUES
('episode-1', NULL, 'Zażółć gęślą jaźń', '猫', NULL, 'Zrób kopię', X'0A', 'hash-ep-1', '2026-12-31 20:00:00', NULL, '["incydent"]'),
('episode-bad', NULL, 'Bad date', NULL, NULL, NULL, NULL, 'hash-ep-bad', 'last week', NULL, '[]');
INSERT INTO entities (id, name, entity_type, embedding, utility, frequency, turns_since, retention, last_access, created_at) VALUES
('entity-1', 'Zażółć-gęślą', 'concept', X'01', 0.5, 0.5, 0, 1.0, NULL, '2026-12-31 20:00:00'),
('entity-2', 'Ollama', 'tool', NULL, 0.5, 0.5, 0, 1.0, NULL, NULL),
('entity-3', 'Ollama', 'project', NULL, 0.5, 0.5, 0, 1.0, NULL, '2026-12-31 21:00:00');
INSERT INTO entity_mentions (memory_id, entity_id, role) VALUES ('fact-a', 'entity-1', 'subject'), ('episode-1', 'entity-2', NULL);
INSERT INTO memory_edges (src_id, dst_id, edge_type, weight, created_at) VALUES
('fact-a', 'fact-c', 'supports', 0.8, '2026-12-31 10:00:00'),
('fact-b', 'episode-1', 'evidence', 1.0, '2027-01-01T08:00:00Z');
INSERT INTO embedding_cache (content_hash, model, embedding, created_at) VALUES ('hash-a', 'model-x', X'0F', '2026-12-31 10:00:00');
INSERT INTO sessions (id, turn_counter, working_memory, updated_at) VALUES
('session-1', 3, '{}', '2026-12-31 10:00:00'),
('session-2', 1, '{}', '2026-12-31 11:00:00');`;

/** The error thrown by `fn`, or undefined when it returns. */
const errorOf = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
};

const expectedKey = (kind: 'fact' | 'episode', id: string, createdAt: string): string =>
  createHash('sha256').update(`${kind}\n${id}\n${createdAt}`).digest('hex');

/**
 * The name and SHA-256 of every file in `dir`; a read must leave this listing unchanged, open WAL logs included. The shared-memory
 * index is compared by name only: Windows refuses to read it while a writer holds it.
 */
const contentsOf = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name): [string, string] => [
        name,
        name.endsWith('-shm') ? '' : createHash('sha256').update(readFileSync(join(dir, name))).digest('hex'),
      ]),
  );

/** Runs `fn` with the temporary directory of this process set to `dir`; os.tmpdir reads TMPDIR on POSIX and TEMP or TMP on Windows. */
const inTempDir = <T>(dir: string, fn: () => T): T => {
  const saved = TEMP_VARS.map((name): [string, string | undefined] => [name, process.env[name]]);
  for (const name of TEMP_VARS) process.env[name] = dir;
  try {
    return fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
};

const NODE_MODES: readonly { label: string; forceNodeSqlite: boolean }[] = [
  { label: 'the default engine', forceNodeSqlite: false },
  { label: 'node:sqlite', forceNodeSqlite: true },
];

for (const mode of NODE_MODES) {
  describe.skipIf(mode.forceNodeSqlite && !NODE_SQLITE_AVAILABLE)(`readReverieDb on ${mode.label}`, () => {
    let base = '';
    let path = '';
    let savedFailure: string | undefined;
    const writers: Writer[] = [];

    const openWriter = (file: string): Writer => {
      const { Database } = loadSqliteEngine({ requireFts5: false });
      if (Database === null) throw new Error('no SQLite engine is available for the test');
      const db = new Database(file);
      // The seed rows reference facts that are not inserted (a broken replacement chain), so foreign keys stay off while seeding.
      db.pragma('foreign_keys = OFF');
      writers.push(db);
      return db;
    };

    /** Applies the migrations up to `version` (WAL, as reverie opens its database), then the seed rows. */
    const buildSchema = (db: Writer, version: number, seed: string): void => {
      db.pragma('journal_mode = WAL');
      db.exec(SCHEMA_MIGRATIONS_TABLE);
      for (const migration of MIGRATIONS.filter((m) => m.version <= version)) {
        db.exec(migration.sql);
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
          migration.version,
          migration.name,
          '2026-12-31T10:00:00Z',
        );
      }
      db.exec(seed);
    };

    /** A closed database file at `version`; the writer is closed, so its log is checkpointed. */
    const createDb = (file: string, version: number, seed = ''): void => {
      const db = openWriter(file);
      buildSchema(db, version, seed);
      db.close();
    };

    beforeEach(() => {
      base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-reverie-db-')));
      path = join(base, 'reverie.db');
      savedFailure = process.env[BETTER_SQLITE3_FAILURE];
      if (mode.forceNodeSqlite) process.env[BETTER_SQLITE3_FAILURE] = '1';
      if (mode.forceNodeSqlite) expect(loadSqliteEngine({ requireFts5: false }).engine).toBe('node:sqlite');
    });

    afterEach(() => {
      for (const db of writers.splice(0)) {
        try {
          db.close();
        } catch {
          // Already closed by the test.
        }
      }
      if (savedFailure === undefined) delete process.env[BETTER_SQLITE3_FAILURE];
      else process.env[BETTER_SQLITE3_FAILURE] = savedFailure;
      copies.frozen = null;
      copies.refused = null;
      copies.after = null;
      rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    });

    it('reads every table of a schema 5 database and leaves the file bytes unchanged', () => {
      const writer = openWriter(path);
      buildSchema(writer, 5, SEED_V5);
      const counters = (writer.prepare('SELECT COUNT(*) AS n FROM daily_stats').get() as { n: number }).n;
      writer.close();
      const before = contentsOf(base);

      const snapshot = readReverieDb(path);

      expect(contentsOf(base)).toEqual(before);
      expect(snapshot.schemaVersion).toBe(5);
      expect(snapshot.facts.map((fact) => fact.id)).toEqual(['fact-a', 'fact-b', 'fact-c', 'fact-d', 'fact-e', 'fact-f']);
      expect(snapshot.facts[0]).toEqual({
        id: 'fact-a',
        key: expectedKey('fact', 'fact-a', '2026-12-30T10:00:00.000Z'),
        content: 'Zażółć gęślą jaźń',
        contentHash: 'hash-a',
        subtype: 'user',
        source: 'explicit',
        confidence: 0.9,
        validFrom: '2026-12-30T10:00:00.000Z',
        createdAt: '2026-12-30T10:00:00.000Z',
        accessedAt: '2026-12-31T09:00:00.000Z',
        supersededBy: 'fact-b',
        tags: ['język', 'polski'],
      });
      expect(snapshot.facts[1]).toEqual({
        id: 'fact-b',
        key: expectedKey('fact', 'fact-b', '2027-01-01T08:30:00.000Z'),
        content: '猫はここにいる',
        contentHash: 'hash-b',
        subtype: 'reference',
        source: 'inferred',
        confidence: 0.5,
        validFrom: '2027-01-01T08:30:00.000Z',
        createdAt: '2027-01-01T08:30:00.000Z',
        accessedAt: '2027-01-01T08:00:00.000Z',
        supersededBy: 'fact-c',
        tags: [],
      });
      expect(snapshot.facts[2]).toMatchObject({
        id: 'fact-c',
        source: null,
        confidence: null,
        accessedAt: null,
        supersededBy: null,
        tags: ['ops'],
      });
      expect(snapshot.facts[3]).toMatchObject({ id: 'fact-d', supersededBy: 'fact-gone', tags: [] });

      expect(snapshot.episodes).toEqual([
        {
          id: 'episode-1',
          key: expectedKey('episode', 'episode-1', '2026-12-31T20:00:00.000Z'),
          situation: 'Zażółć gęślą jaźń',
          action: '猫',
          outcome: null,
          preemptive: 'Zrób kopię',
          contentHash: 'hash-ep-1',
          createdAt: '2026-12-31T20:00:00.000Z',
          accessedAt: null,
          tags: ['incydent'],
        },
      ]);
      expect(snapshot.entities).toEqual([
        { id: 'entity-1', name: 'Zażółć-gęślą', entityType: 'concept', createdAt: '2026-12-31T20:00:00.000Z' },
        { id: 'entity-2', name: 'Ollama', entityType: 'tool', createdAt: null },
        { id: 'entity-3', name: 'Ollama', entityType: 'project', createdAt: '2026-12-31T21:00:00.000Z' },
      ]);
      expect(snapshot.mentions).toEqual([
        { memoryId: 'episode-1', entityId: 'entity-2', role: null },
        { memoryId: 'fact-a', entityId: 'entity-1', role: 'subject' },
      ]);
      expect(snapshot.edges).toEqual([
        { srcId: 'fact-a', dstId: 'fact-c', edgeType: 'supports', weight: 0.8, createdAt: '2026-12-31T10:00:00.000Z' },
        { srcId: 'fact-b', dstId: 'episode-1', edgeType: 'evidence', weight: 1, createdAt: '2027-01-01T08:00:00.000Z' },
      ]);
      expect(snapshot.legacyLinks).toEqual([]);
      expect(snapshot.supersessions).toEqual([
        { from: 'fact-a', to: 'fact-b' },
        { from: 'fact-b', to: 'fact-c' },
        { from: 'fact-d', to: 'fact-gone' },
        { from: 'fact-e', to: 'fact-f' },
        { from: 'fact-f', to: 'fact-e' },
      ]);
      expect(snapshot.chains).toEqual({ broken: [{ from: 'fact-d', missing: 'fact-gone' }], cycles: [['fact-e', 'fact-f']] });
      expect(snapshot.skipped).toEqual([
        { table: 'facts', id: 'fact-bad-date', reason: 'valid_from is missing or is not a valid date' },
        { table: 'facts', id: 'fact-bad-tags', reason: 'tags is not a JSON array of strings' },
        { table: 'episodes', id: 'episode-bad', reason: 'created_at is missing or is not a valid date' },
      ]);
      expect(snapshot.absent).toEqual([]);
      expect(snapshot.notes).toEqual([]);
      expect(snapshot.omitted).toEqual({ vectors: 4, groups: 1, counters, clock: 1, sessions: 2 });
      expect(snapshot.deletedEntries).toBe('not-recorded');
      expect(snapshot.exportRecords).toEqual(new Map());
    });

    it('reads a self-replacement as a cycle of one fact', () => {
      createDb(path, 5, `
        INSERT INTO facts (id, content, content_hash, valid_from, superseded_by, created_at)
        VALUES ('fact-self', 'Self', 'hash-self', '2026-12-31 10:00:00', 'fact-self', '2026-12-31 10:00:00');`);
      expect(readReverieDb(path).chains).toEqual({ broken: [], cycles: [['fact-self']] });
    });

    it('keeps the stable key when the same fact id and created time are in another database', () => {
      const other = join(base, 'other.db');
      const seed = `INSERT INTO facts (id, content, content_hash, valid_from, created_at)
        VALUES ('fact-same', 'Same', 'hash-same', '2026-12-31 10:00:00', '2026-12-31 10:00:00');`;
      createDb(path, 5, seed);
      createDb(other, 5, seed);
      const [first] = readReverieDb(path).facts;
      const [second] = readReverieDb(other).facts;
      expect(first?.key).toBe(second?.key);
      expect(first?.key).toBe(expectedKey('fact', 'fact-same', '2026-12-31T10:00:00.000Z'));
    });

    it.each([1, 2, 3, 4])('reads a schema %i database and names the tables it does not have', (version) => {
      const seed = `
        INSERT INTO facts (id, cluster_id, content, content_hash, source, confidence, valid_from, created_at, accessed_at)
        VALUES ('fact-old', NULL, 'Stare wspomnienie', 'hash-old', 'inferred', 1.0, '2026-06-01 08:00:00', '2026-06-01 08:00:00', NULL);
        INSERT INTO episodes (id, cluster_id, situation, action, outcome, content_hash, created_at, accessed_at)
        VALUES ('episode-old', NULL, 'Sytuacja', 'Akcja', 'Wynik', 'hash-ep-old', '2026-06-01 08:00:00', NULL);
        INSERT INTO fact_episode_links (fact_id, episode_id, link_type) VALUES ('fact-old', 'episode-old', NULL);
        ${version >= 2 ? `UPDATE facts SET tags = '["stare"]' WHERE id = 'fact-old';` : ''}`;
      createDb(path, version, seed);

      const snapshot = readReverieDb(path);

      expect(snapshot.schemaVersion).toBe(version);
      expect(snapshot.facts).toMatchObject([{ id: 'fact-old', tags: version === 1 ? [] : ['stare'] }]);
      expect(snapshot.episodes).toMatchObject([{ id: 'episode-old', tags: [] }]);
      expect(snapshot.legacyLinks).toEqual([{ factId: 'fact-old', episodeId: 'episode-old', linkType: 'evidence' }]);
      expect(snapshot.edges).toEqual([]);
      expect(snapshot.entities).toEqual([]);
      expect(snapshot.mentions).toEqual([]);
      const absentTables = snapshot.absent.map((entry) => entry.table).sort();
      const expectedAbsent = version <= 2
        ? ['daily_stats', 'decay_state', 'entities', 'entity_mentions', 'memory_edges']
        : ['entities', 'entity_mentions', 'memory_edges'];
      expect(absentTables).toEqual(expectedAbsent);
      for (const entry of snapshot.absent) {
        expect(entry.reason).toMatch(/schema \d+|table is missing/);
      }
    });

    it('refuses a schema 5 database whose entity_mentions table is missing instead of reading it as empty', () => {
      createDb(path, 5, SEED_V5);
      const writer = openWriter(path);
      writer.exec('DROP TABLE entity_mentions');
      writer.close();

      const thrown = errorOf(() => readReverieDb(path));
      expect(thrown).toBeInstanceOf(ReverieDbError);
      expect((thrown as ReverieDbError).code).toBe('unknown-schema');
      expect((thrown as ReverieDbError).message).toMatch(/entity_mentions/);
    });

    it('refuses a database without a facts table', () => {
      createDb(path, 5);
      const writer = openWriter(path);
      writer.exec('DROP TABLE facts');
      writer.close();

      const thrown = errorOf(() => readReverieDb(path));
      expect(thrown).toBeInstanceOf(ReverieDbError);
      expect((thrown as ReverieDbError).code).toBe('unknown-schema');
      expect((thrown as ReverieDbError).message).toMatch(/facts/);
    });

    it('refuses a database whose facts table lacks a column the import reads', () => {
      createDb(path, 5, SEED_V5);
      const writer = openWriter(path);
      writer.exec('ALTER TABLE facts DROP COLUMN valid_from');
      writer.close();

      const thrown = errorOf(() => readReverieDb(path));
      expect(thrown).toBeInstanceOf(ReverieDbError);
      expect((thrown as ReverieDbError).code).toBe('unknown-schema');
      expect((thrown as ReverieDbError).message).toMatch(/valid_from/);
    });

    it('keeps a fact and an episode whose accessed_at is not a date, with no access time, and notes both', () => {
      createDb(path, 5, `
        INSERT INTO facts (id, content, content_hash, valid_from, created_at, accessed_at)
        VALUES ('fact-odd-access', 'Odd access', 'hash-odd-access', '2026-12-31 10:00:00', '2026-12-31 10:00:00', 'never');
        INSERT INTO episodes (id, situation, content_hash, created_at, accessed_at)
        VALUES ('episode-odd-access', 'Odd', 'hash-ep-odd-access', '2026-12-31 10:00:00', '');`);

      const snapshot = readReverieDb(path);

      expect(snapshot.facts).toMatchObject([{ id: 'fact-odd-access', accessedAt: null }]);
      expect(snapshot.episodes).toMatchObject([{ id: 'episode-odd-access', accessedAt: null }]);
      expect(snapshot.skipped).toEqual([]);
      expect(snapshot.notes).toEqual([
        { table: 'facts', id: 'fact-odd-access', field: 'accessed_at', reason: expect.any(String) },
        { table: 'episodes', id: 'episode-odd-access', field: 'accessed_at', reason: expect.any(String) },
      ]);
    });

    it('reads a WAL database whose log has not been checkpointed, and leaves the file and its log unchanged', () => {
      const writer = openWriter(path);
      writer.pragma('wal_autocheckpoint = 0');
      buildSchema(writer, 5, SEED_V5);
      expect(existsSync(`${path}-wal`)).toBe(true);
      const before = contentsOf(base);

      const snapshot = readReverieDb(path);

      expect(contentsOf(base)).toEqual(before);
      expect(snapshot.facts.map((fact) => fact.id)).toHaveLength(6);
      expect(snapshot.episodes).toHaveLength(1);
    });

    it.skipIf(process.platform === 'win32')(
      'reads the committed rows that are only in the log of a database reached through a symbolic link',
      () => {
        createDb(path, 5, SEED_V5);
        const writer = openWriter(path);
        writer.pragma('wal_autocheckpoint = 0');
        writer.prepare(
          `INSERT INTO facts (id, content, content_hash, valid_from, created_at)
           VALUES ('fact-log-only', 'Only in the log', 'hash-log-only', '2027-01-01 10:00:00', '2027-01-01 10:00:00')`,
        ).run();
        expect(existsSync(`${path}-wal`)).toBe(true);
        const link = join(base, 'linked.db');
        symlinkSync(path, link);

        const snapshot = readReverieDb(link);

        expect(snapshot.facts.map((fact) => fact.id)).toContain('fact-log-only');
        expect(snapshot.facts).toHaveLength(7);
      },
    );

    it('reads the committed rows while another connection has a write in progress', () => {
      const writer = openWriter(path);
      writer.pragma('wal_autocheckpoint = 0');
      buildSchema(writer, 5, SEED_V5);
      writer.exec('BEGIN IMMEDIATE');
      writer.prepare(
        `INSERT INTO facts (id, content, content_hash, valid_from, created_at)
         VALUES ('fact-pending', 'Not committed', 'hash-pending', '2027-01-01 10:00:00', '2027-01-01 10:00:00')`,
      ).run();
      const before = contentsOf(base);

      const snapshot = readReverieDb(path);

      expect(contentsOf(base)).toEqual(before);
      expect(snapshot.facts.map((fact) => fact.id)).not.toContain('fact-pending');
      expect(snapshot.facts).toHaveLength(6);
      writer.exec('ROLLBACK');
    });

    it('reads a hot rollback journal beside the database, rolls it back in the copy, and leaves the files unchanged', () => {
      const writer = openWriter(path);
      buildSchema(writer, 5, SEED_V5);
      writer.pragma('journal_mode = DELETE');
      // A cache smaller than the transaction makes SQLite sync the journal and write pages to the database before the commit. The journal
      // is hot only once its header holds the magic number, and the sync is what writes it.
      writer.pragma('cache_size = 1');
      writer.exec('BEGIN IMMEDIATE');
      const insert = writer.prepare(
        `INSERT INTO facts (id, content, content_hash, valid_from, created_at)
         VALUES (?, ?, 'hash-hot', '2027-01-01 10:00:00', '2027-01-01 10:00:00')`,
      );
      for (let i = 0; i < 64; i += 1) insert.run(`fact-hot-${i}`, 'x'.repeat(4096));
      expect(existsSync(`${path}-journal`)).toBe(true);
      expect(readFileSync(`${path}-journal`)[0]).toBe(0xd9);
      const before = contentsOf(base);

      const snapshot = readReverieDb(path);

      expect(contentsOf(base)).toEqual(before);
      expect(snapshot.facts.filter((fact) => fact.id.startsWith('fact-hot'))).toEqual([]);
      expect(snapshot.facts).toHaveLength(6);
      writer.exec('ROLLBACK');
    });

    it('reads the export records of a copy: a row is true while it holds its recorded digest, and false once it changed', () => {
      createDb(path, 5, SEED_V5);
      const writer = openWriter(path);
      const fact = writer.prepare('SELECT * FROM facts WHERE id = ?').get('fact-a') as Record<string, unknown>;
      writer.exec('CREATE TABLE omc_export (layer TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (layer, id))');
      const record = writer.prepare('INSERT INTO omc_export (layer, id, digest) VALUES (?, ?, ?)');
      record.run('fact', 'fact-a', rowDigest(fact));
      record.run('fact', 'fact-b', 'a digest the row does not hold');
      record.run('fact', 'fact-gone', 'a row that is not in the database');
      writer.close();

      expect(readReverieDb(path).exportRecords).toEqual(new Map([
        [rowKey('fact', 'fact-a'), true],
        [rowKey('fact', 'fact-b'), false],
      ]));
    });

    it('refuses a database whose schema version is newer than 5', () => {
      createDb(path, 5, SEED_V5);
      const writer = openWriter(path);
      writer.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (6, ?, ?)').run(
        'future',
        '2027-06-01T00:00:00Z',
      );
      writer.close();

      expect(() => readReverieDb(path)).toThrow(ReverieDbError);
      expect(() => readReverieDb(path)).toThrow('schema version 6 is not supported');
    });

    it('refuses a database without a schema_migrations table', () => {
      const writer = openWriter(path);
      writer.exec('CREATE TABLE facts (id TEXT PRIMARY KEY)');
      writer.close();
      const thrown = errorOf(() => readReverieDb(path));
      expect(thrown).toBeInstanceOf(ReverieDbError);
      expect((thrown as ReverieDbError).code).toBe('unknown-schema');
    });

    it('refuses a missing file and a file that is not a database', () => {
      const missing = errorOf(() => readReverieDb(join(base, 'missing.db')));
      expect((missing as ReverieDbError).code).toBe('missing');
      writeFileSync(path, 'this is not a SQLite database, just text padding to fill a page of bytes\n'.repeat(64));
      const unreadable = errorOf(() => readReverieDb(path));
      expect(unreadable).toBeInstanceOf(ReverieDbError);
      expect((unreadable as ReverieDbError).code).toBe('unreadable');
    });

    it('reads the database again when it changes after the copy, even when its size and time stay the same', () => {
      createDb(path, 5, SEED_V5);
      const changed = join(base, 'changed.db');
      createDb(changed, 5, SEED_V5.replace("'Tea at 18:00'", "'Tea at 19:00'"));
      const stat = statSync(path);
      expect(statSync(changed).size).toBe(stat.size);
      copies.frozen = { path, stat };
      copies.after = { from: path, run: () => writeFileSync(path, readFileSync(changed)) };

      const snapshot = readReverieDb(path);

      expect(snapshot.facts.find((fact) => fact.id === 'fact-c')?.content).toBe('Tea at 19:00');
    });

    it.each([
      ['EACCES', 'unreadable'],
      ['EBUSY', 'busy'],
    ] as const)(
      'gives %s as the reason %s when the database cannot be copied, and leaves nothing in the temporary directory',
      (code, expected) => {
        createDb(path, 5, SEED_V5);
        const tempRoot = join(base, 'tmp');
        mkdirSync(tempRoot);
        copies.refused = { from: path, code };

        const thrown = inTempDir(tempRoot, () => errorOf(() => readReverieDb(path))) as ReverieDbError;

        expect(thrown).toBeInstanceOf(ReverieDbError);
        expect(thrown.code).toBe(expected);
        if (expected === 'unreadable') expect(thrown.message).toContain(code);
        expect(readdirSync(tempRoot)).toEqual([]);
      },
    );

    it('leaves nothing in the temporary directory after a read', () => {
      createDb(path, 5, SEED_V5);
      const tempRoot = join(base, 'tmp');
      mkdirSync(tempRoot);

      inTempDir(tempRoot, () => readReverieDb(path));

      expect(readdirSync(tempRoot)).toEqual([]);
    });

    it('leaves nothing in the temporary directory after a read that fails on the file', () => {
      writeFileSync(path, 'this is not a SQLite database, just text padding to fill a page of bytes\n'.repeat(64));
      const tempRoot = join(base, 'tmp');
      mkdirSync(tempRoot);

      const thrown = inTempDir(tempRoot, () => errorOf(() => readReverieDb(path))) as ReverieDbError;

      expect(thrown.code).toBe('unreadable');
      expect(readdirSync(tempRoot)).toEqual([]);
    });

    it('removes only the copy directories of earlier reads that are older than an hour, and never follows a link', () => {
      createDb(path, 5, SEED_V5);
      const tempRoot = join(base, 'tmp');
      mkdirSync(tempRoot);
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const outside = join(base, 'outside');
      mkdirSync(outside);
      writeFileSync(join(outside, 'keep.txt'), 'outside\n');

      const stale = join(tempRoot, 'omc-reverie-read-stale');
      mkdirSync(stale);
      writeFileSync(join(stale, 'reverie.db'), 'an earlier copy\n');
      utimesSync(stale, old, old);
      mkdirSync(join(tempRoot, 'omc-reverie-read-fresh'));
      symlinkSync(outside, join(tempRoot, 'omc-reverie-read-link'), 'junction');
      mkdirSync(join(tempRoot, 'unrelated'));
      utimesSync(join(tempRoot, 'unrelated'), old, old);

      inTempDir(tempRoot, () => readReverieDb(path));

      expect(readdirSync(tempRoot).sort()).toEqual(['omc-reverie-read-fresh', 'omc-reverie-read-link', 'unrelated']);
      expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('outside\n');
    });
  });
}

describe('toUtcIso', () => {
  it.each([
    ['2026-12-31 23:30:00', '2026-12-31T23:30:00.000Z'],
    ['2027-01-01T09:30:00+01:00', '2027-01-01T08:30:00.000Z'],
    ['2027-01-01T08:30:00Z', '2027-01-01T08:30:00.000Z'],
    ['2027-01-01T03:30:00.250-05:00', '2027-01-01T08:30:00.250Z'],
  ])('converts %s to UTC', (input, expected) => {
    expect(toUtcIso(input)).toBe(expected);
  });

  it.each(['2027-01-01', 'yesterday', '2027-13-01 10:00:00', ''])('rejects %j', (input) => {
    expect(toUtcIso(input)).toBeNull();
  });
});
