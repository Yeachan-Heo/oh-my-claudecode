import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { importExtracts } from '../../scripts/lib/auto-memory-store.mjs';
import { memoryOmcRoot } from '../../scripts/lib/memory-root.mjs';
import {
  appendEvent,
  closeEvents,
  deleteSessionSummary,
  eventsDbPath,
  insertSummary,
  openEvents,
  sessionSummaryAccess,
  sessionSummaryRows,
  summaryRows,
  upsertExtract,
} from '../../scripts/lib/observation-store.mjs';
// @ts-expect-error the observer is a standalone JavaScript module without a declaration file
import { IDLE_CLOSE_MS, runObserver } from '../../scripts/lib/observer.mjs';

type Db = NonNullable<ReturnType<typeof openEvents>>;
// The statements the tests run on the events database itself: the store API does not expose them.
interface SqlDb {
  prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown; run(...args: unknown[]): unknown };
}
type ExtractRow = { session: string; ts: number; checkout: string; extract: string };

interface RawDb {
  exec(sql: string): void;
  close(): void;
}
const RawDatabase = createRequire(import.meta.url)('better-sqlite3') as new (file: string) => RawDb;

const run = promisify(execFile);
const ON = { OMC_MEMORY: '1', OMC_OBSERVATIONS: '1' };
const answer = (text: string) => ({
  code: 0,
  stdout: JSON.stringify({ type: 'result', is_error: false, result: text }),
  stderr: '',
  error: null,
  timedOut: false,
});
const sqlOf = (db: Db) => db as unknown as SqlDb;
const summary = (text: string) => ({ investigated: text, learned: '', completed: '', notes: '' });

// The summaries table as the first schema wrote it, with one batch of an old session.
const OLD_SUMMARIES = `
CREATE TABLE summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  ts INTEGER NOT NULL,
  investigated TEXT NOT NULL,
  learned TEXT NOT NULL,
  completed TEXT NOT NULL,
  notes TEXT NOT NULL
);
INSERT INTO summaries (session, ts, investigated, learned, completed, notes)
  VALUES ('old-session', 1700000000000, 'old investigated', 'old learned', 'old completed', 'old notes');
`;

// A child process that writes to the same events database as the test. It runs in its own Node process, so the writers really are
// concurrent, and it reads everything it needs from its environment. Sessions are named by SUMMARY_TEST_PREFIX and a number, counted up
// or down by SUMMARY_TEST_ORDER.
const CHILD = `
const env = process.env;
const store = await import(env.SUMMARY_TEST_STORE_URL);
const db = store.openEvents(env.SUMMARY_TEST_OMC_ROOT);
try {
  if (env.SUMMARY_TEST_MODE === 'import') {
    const { importExtracts } = await import(env.SUMMARY_TEST_IMPORT_URL);
    importExtracts(db, env.SUMMARY_TEST_STORE, env);
  } else {
    const count = Number(env.SUMMARY_TEST_COUNT);
    for (let i = 0; i < count; i += 1) {
      const n = env.SUMMARY_TEST_ORDER === 'desc' ? count - 1 - i : i;
      const session = env.SUMMARY_TEST_PREFIX + String(n).padStart(3, '0');
      if (env.SUMMARY_TEST_MODE === 'observer') {
        store.insertSummary(db, session, n + 1, { investigated: 'looked ' + n, learned: '', completed: '', notes: '' }, env.SUMMARY_TEST_CHECKOUT);
      } else {
        store.upsertExtract(db, session, n + 1, env.SUMMARY_TEST_CHECKOUT, 'extract ' + n);
      }
    }
  }
} finally {
  store.closeEvents(db);
}
`;

describe('session summary store (observation-store.mjs, auto-memory-store.mjs)', () => {
  let base: string;
  let omcRoot: string;
  let jev: string;
  let project: string;
  let store: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-session-summary-')));
    omcRoot = join(base, 'omc');
    jev = join(base, 'jev');
    project = join(base, 'project');
    store = join(omcRoot, 'auto-memory', 'project-store');
    mkdirSync(project, { recursive: true });
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, 'jobs.json'), JSON.stringify({ 'sess-a': { mtimeMs: 1, state: 'done', at: 1, cwd: project } }));
    env = { ...ON, OMC_JEV_LOG_DIR: jev };
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function writeExtract(session: string, text: string, when: string): void {
    mkdirSync(join(store, 'raw'), { recursive: true });
    const file = join(store, 'raw', `${session}.md`);
    writeFileSync(file, text);
    const time = new Date(when);
    utimesSync(file, time, time);
  }

  function writeOldFile(): void {
    const file = eventsDbPath(omcRoot);
    mkdirSync(dirname(file), { recursive: true });
    const old = new RawDatabase(file);
    try {
      old.exec(OLD_SUMMARIES);
    } finally {
      old.close();
    }
  }

  function extractRows(db: Db): ExtractRow[] {
    return sqlOf(db).prepare("SELECT session, ts, checkout, extract FROM session_summaries WHERE extract <> '' ORDER BY session").all() as ExtractRow[];
  }

  function count(db: Db, sql: string, ...args: unknown[]): number {
    return (sqlOf(db).prepare(sql).get(...args) as { n: number }).n;
  }

  function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...env,
      SUMMARY_TEST_STORE_URL: new URL('../../scripts/lib/observation-store.mjs', import.meta.url).href,
      SUMMARY_TEST_IMPORT_URL: new URL('../../scripts/lib/auto-memory-store.mjs', import.meta.url).href,
      SUMMARY_TEST_OMC_ROOT: omcRoot,
      SUMMARY_TEST_STORE: store,
      SUMMARY_TEST_CHECKOUT: project,
      SUMMARY_TEST_COUNT: '50',
      SUMMARY_TEST_ORDER: 'asc',
      SUMMARY_TEST_PREFIX: '',
      ...extra,
    };
  }

  function runChild(extra: Record<string, string>) {
    return run(process.execPath, ['--input-type=module', '-e', CHILD], { env: childEnv(extra) });
  }

  it('importing the raw extracts twice leaves the same rows, and the raw files stay', () => {
    writeExtract('sess-a', 'first extract', '2026-12-01T10:00:00Z');
    writeExtract('sess-b', 'second extract', '2026-12-02T10:00:00Z');
    const db = openEvents(omcRoot)!;
    try {
      expect(importExtracts(db, store, env)).toBe(2);
      const rows = extractRows(db);
      expect(rows).toEqual([
        { session: 'sess-a', ts: Math.trunc(statSync(join(store, 'raw', 'sess-a.md')).mtimeMs), checkout: project, extract: 'first extract' },
        { session: 'sess-b', ts: Math.trunc(statSync(join(store, 'raw', 'sess-b.md')).mtimeMs), checkout: '', extract: 'second extract' },
      ]);
      expect(importExtracts(db, store, env)).toBe(0);
      expect(extractRows(db)).toEqual(rows);
    } finally {
      closeEvents(db);
    }
    expect(readFileSync(join(store, 'raw', 'sess-a.md'), 'utf8')).toBe('first extract');
    expect(readFileSync(join(store, 'raw', 'sess-b.md'), 'utf8')).toBe('second extract');
  });

  it('a changed extract replaces the extract of its session, so a session keeps one extract', () => {
    writeExtract('sess-a', 'version one', '2026-12-01T10:00:00Z');
    const db = openEvents(omcRoot)!;
    try {
      importExtracts(db, store, env);
      writeExtract('sess-a', 'version two', '2026-12-03T10:00:00Z');
      expect(importExtracts(db, store, env)).toBe(1);
      expect(extractRows(db).map((row) => row.extract)).toEqual(['version two']);
    } finally {
      closeEvents(db);
    }
  });

  it('a session that was ever off-record is not imported, also after on-record', () => {
    setOffRecord({ sessionId: 'sess-off', offRecord: true }, env);
    writeExtract('sess-off', 'secret extract', '2026-12-01T10:00:00Z');
    writeExtract('sess-a', 'public extract', '2026-12-01T10:00:00Z');
    setOffRecord({ sessionId: 'sess-off', offRecord: false }, env);
    const db = openEvents(omcRoot)!;
    try {
      expect(importExtracts(db, store, env)).toBe(1);
      expect(extractRows(db).map((row) => row.session)).toEqual(['sess-a']);
    } finally {
      closeEvents(db);
    }
    expect(readFileSync(join(store, 'raw', 'sess-off.md'), 'utf8')).toBe('secret extract');
  });

  it('the observer skips a session that was ever off-record, and stores the checkout on the session record', async () => {
    // The project is a repository, so its memory location is its own .omc and the events of the test stay in omcRoot.
    execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
    const db = openEvents(omcRoot)!;
    const now = Date.now();
    try {
      appendEvent(db, { session: 'obs-off', ts: now, tool: 'Bash', paths: null, command: 'ls', exit_code: 0, result_tail: '' });
      appendEvent(db, { session: 'obs-on', ts: now, tool: 'Bash', paths: null, command: 'ls', exit_code: 0, result_tail: '' });
    } finally {
      closeEvents(db);
    }
    setOffRecord({ sessionId: 'obs-off', offRecord: true }, env);
    setOffRecord({ sessionId: 'obs-off', offRecord: false }, env);
    const xml = '<observation><type>decision</type><title>t</title><narrative>n</narrative><files></files><concepts>c</concepts></observation>'
      + '<summary><investigated>looked</investigated><learned></learned><completed></completed><notes></notes></summary>';
    await runObserver({ omcRoot, directory: project, env, now: now + IDLE_CLOSE_MS * 2, runModel: async () => answer(xml) });
    // The events stay in the state root, while the summaries and the session records go to the memory location of the project.
    const storeRoot = await memoryOmcRoot(project);
    expect(storeRoot).not.toBeNull();
    const events = openEvents(omcRoot)!;
    const after = openEvents(storeRoot as string)!;
    try {
      expect(count(after, "SELECT COUNT(*) AS n FROM summaries WHERE session = 'obs-off'")).toBe(0);
      expect(count(after, "SELECT COUNT(*) AS n FROM session_summaries WHERE session = 'obs-off'")).toBe(0);
      expect(count(after, "SELECT COUNT(*) AS n FROM observations WHERE session = 'obs-off'")).toBe(0);
      expect(count(events, "SELECT COUNT(*) AS n FROM events WHERE session = 'obs-off'")).toBe(0);
      expect(summaryRows(after, 10).map((row) => [row.session, row.investigated])).toEqual([['obs-on', 'looked']]);
      expect(count(after, "SELECT COUNT(*) AS n FROM session_summaries WHERE session = 'obs-on' AND producer = 'observer' AND checkout = ?", project)).toBe(1);
    } finally {
      closeEvents(after);
      closeEvents(events);
    }
  });

  it('a database from before the session records opens with its rows, and the new writers work on it', () => {
    writeOldFile();
    writeExtract('sess-a', 'extract on the old file', '2026-12-01T10:00:00Z');
    const db = openEvents(omcRoot)!;
    try {
      expect(summaryRows(db, 10)).toEqual([
        { id: 1, session: 'old-session', ts: 1700000000000, investigated: 'old investigated', learned: 'old learned', completed: 'old completed', notes: 'old notes' },
      ]);
      expect(sessionSummaryRows(db)).toEqual([
        {
          id: 1,
          session: 'old-session',
          producer: 'observer',
          checkout: '',
          ts: 1700000000000,
          batches: [{ id: 1, ts: 1700000000000, investigated: 'old investigated', learned: 'old learned', completed: 'old completed', notes: 'old notes' }],
          extract: '',
        },
      ]);
      expect(insertSummary(db, 'new-session', 1700000001000, summary('i'), project)).toBe(2);
      expect(summaryRows(db, 10).map((row) => row.session)).toEqual(['new-session', 'old-session']);
      expect(importExtracts(db, store, env)).toBe(1);
      expect(sessionSummaryRows(db).map((row) => [row.session, row.producer, row.extract])).toEqual([
        ['sess-a', 'extract', 'extract on the old file'],
        ['new-session', 'observer', ''],
        ['old-session', 'observer', ''],
      ]);
    } finally {
      closeEvents(db);
    }
  });

  it('an extract is not read by the old summaries reader, and the summaries table keeps its first shape', () => {
    const db = openEvents(omcRoot)!;
    try {
      expect(upsertExtract(db, 'sess-x', 1000, project, 'only an extract')).toBe(true);
      expect(summaryRows(db, 10)).toEqual([]);
      expect(sqlOf(db).prepare('SELECT session FROM summaries').all()).toEqual([]);
      expect((sqlOf(db).prepare('PRAGMA table_info(summaries)').all() as Array<{ name: string }>).map((column) => column.name))
        .toEqual(['id', 'session', 'ts', 'investigated', 'learned', 'completed', 'notes']);
      expect(sessionSummaryRows(db)).toEqual([
        expect.objectContaining({ session: 'sess-x', producer: 'extract', extract: 'only an extract', batches: [] }),
      ]);
    } finally {
      closeEvents(db);
    }
  });

  it('the observer first owns a session, so the extract is refused', () => {
    const db = openEvents(omcRoot)!;
    try {
      expect(insertSummary(db, 'sess-o', 1000, summary('looked'), project)).toEqual(expect.any(Number));
      expect(sessionSummaryAccess(db, 'sess-o', 'extract')).toEqual({ allowed: false, owner: 'observer', deleted: false });
      expect(sessionSummaryAccess(db, 'sess-o', 'observer')).toEqual({ allowed: true, owner: 'observer', deleted: false });
      expect(upsertExtract(db, 'sess-o', 2000, project, 'late extract')).toBe(false);
      expect(sessionSummaryRows(db)).toEqual([
        expect.objectContaining({ session: 'sess-o', producer: 'observer', checkout: project, extract: '' }),
      ]);
      expect(sessionSummaryRows(db)[0].batches).toHaveLength(1);
    } finally {
      closeEvents(db);
    }
  });

  it('the extract first owns a session, so the observer is refused and stores nothing', () => {
    const db = openEvents(omcRoot)!;
    try {
      expect(upsertExtract(db, 'sess-e', 1000, project, 'the extract')).toBe(true);
      expect(upsertExtract(db, 'sess-e', 1500, project, 'the extract, revised')).toBe(true);
      expect(sessionSummaryAccess(db, 'sess-e', 'observer')).toEqual({ allowed: false, owner: 'extract', deleted: false });
      expect(insertSummary(db, 'sess-e', 2000, summary('late batch'), project)).toBeNull();
      expect(count(db, 'SELECT COUNT(*) AS n FROM summaries WHERE session = ?', 'sess-e')).toBe(0);
      expect(sessionSummaryRows(db)).toEqual([
        expect.objectContaining({ session: 'sess-e', producer: 'extract', extract: 'the extract, revised', batches: [] }),
      ]);
    } finally {
      closeEvents(db);
    }
  });

  it('a session with observer batches from before its record belongs to the observer', () => {
    writeOldFile();
    const db = openEvents(omcRoot)!;
    try {
      expect(sessionSummaryAccess(db, 'old-session', 'extract')).toEqual({ allowed: false, owner: 'observer', deleted: false });
      expect(upsertExtract(db, 'old-session', 2000, project, 'late extract')).toBe(false);
      expect(summaryRows(db, 10).map((row) => row.session)).toEqual(['old-session']);
      // A batch of an old writer that runs after the file was opened: the session has no record yet, and the batch still makes it the observer's.
      sqlOf(db).prepare("INSERT INTO summaries (session, ts, investigated, learned, completed, notes) VALUES ('late-old', 3000, 'late', '', '', '')").run();
      expect(sessionSummaryAccess(db, 'late-old', 'extract')).toEqual({ allowed: false, owner: 'observer', deleted: false });
      expect(upsertExtract(db, 'late-old', 4000, project, 'late extract')).toBe(false);
      // Newest first by ts: the record of late-old takes the newest batch ts of its session (3000), which is older than old-session's.
      expect(sessionSummaryRows(db).map((row) => [row.session, row.producer])).toEqual([['old-session', 'observer'], ['late-old', 'observer']]);
    } finally {
      closeEvents(db);
    }
  });

  it('a session with batches and an extract at once gives one result with both texts', () => {
    const db = openEvents(omcRoot)!;
    try {
      expect(upsertExtract(db, 'sess-m', 1000, project, 'the extract')).toBe(true);
      // A batch written by a version that has no session records goes straight to the table.
      sqlOf(db).prepare("INSERT INTO summaries (session, ts, investigated, learned, completed, notes) VALUES ('sess-m', 2000, 'old batch', '', '', '')").run();
      expect(sessionSummaryRows(db)).toEqual([
        expect.objectContaining({
          session: 'sess-m',
          producer: 'extract',
          extract: 'the extract',
          batches: [expect.objectContaining({ investigated: 'old batch' })],
        }),
      ]);
    } finally {
      closeEvents(db);
    }
  });

  it('batches come oldest first by ts and id, and nothing is cut short', () => {
    const db = openEvents(omcRoot)!;
    try {
      insertSummary(db, 'sess-k', 2000, summary('second'), project);
      insertSummary(db, 'sess-k', 1000, summary('first'), project);
      insertSummary(db, 'sess-k', 1000, summary('first, later id'), project);
      const [row] = sessionSummaryRows(db);
      expect(row.batches.map((batch) => batch.investigated)).toEqual(['first', 'first, later id', 'second']);
    } finally {
      closeEvents(db);
    }
  });

  it('off-record sessions and the session filter are applied before the limit', () => {
    const db = openEvents(omcRoot)!;
    try {
      insertSummary(db, 'on-old', 100, summary('a'), project);
      insertSummary(db, 'on-new', 200, summary('b'), project);
      for (let i = 0; i < 3; i += 1) insertSummary(db, `off-${i}`, 300 + i, summary('secret'), project);
      const isOff = (session: string) => session.startsWith('off-');
      expect(sessionSummaryRows(db, { limit: 2, isOff }).map((row) => row.session)).toEqual(['on-new', 'on-old']);
      expect(sessionSummaryRows(db, { limit: 1, sessions: ['off-0', 'on-old'], isOff }).map((row) => row.session)).toEqual(['on-old']);
      expect(sessionSummaryRows(db, { limit: 5, sessions: ['on-old'] }).map((row) => row.session)).toEqual(['on-old']);
    } finally {
      closeEvents(db);
    }
  });

  it('a deleted session loses its batches and its extract, and no import or summary brings them back', () => {
    writeExtract('sess-d', 'deleted extract', '2026-12-01T10:00:00Z');
    const db = openEvents(omcRoot)!;
    try {
      expect(importExtracts(db, store, env)).toBe(1);
      insertSummary(db, 'sess-b', 1000, summary('batch'), project);
      deleteSessionSummary(db, 'sess-d', 3000);
      deleteSessionSummary(db, 'sess-b', 3000);
      deleteSessionSummary(db, 'sess-z', 3000);
      expect(sessionSummaryRows(db)).toEqual([]);
      expect(count(db, 'SELECT COUNT(*) AS n FROM summaries WHERE session = ?', 'sess-b')).toBe(0);
      expect(count(db, "SELECT COUNT(*) AS n FROM session_summaries WHERE extract <> ''")).toBe(0);
      expect(sessionSummaryAccess(db, 'sess-d', 'extract')).toEqual({ allowed: false, owner: 'extract', deleted: true });
      expect(importExtracts(db, store, env)).toBe(0);
      expect(upsertExtract(db, 'sess-d', 4000, project, 'again')).toBe(false);
      expect(insertSummary(db, 'sess-b', 4000, summary('again'), project)).toBeNull();
      expect(insertSummary(db, 'sess-z', 4000, summary('again'), project)).toBeNull();
      expect(sessionSummaryRows(db)).toEqual([]);
    } finally {
      closeEvents(db);
    }
    // The raw file and the project summary file are the caller's to remove: the store leaves the raw file alone.
    expect(readFileSync(join(store, 'raw', 'sess-d.md'), 'utf8')).toBe('deleted extract');
  });

  it('a write that fails after it took the session leaves no record and no batch, and the other producer can still write', () => {
    const db = openEvents(omcRoot)!;
    try {
      expect(insertSummary(db, 'sess-cut', 1000, summary('first batch'), project)).toEqual(expect.any(Number));
      const broken = {
        get investigated(): string {
          throw new Error('interrupted');
        },
        learned: '',
        completed: '',
        notes: '',
      };
      expect(() => insertSummary(db, 'sess-cut', 2000, broken, project)).toThrow('interrupted');
      expect(count(db, 'SELECT COUNT(*) AS n FROM summaries WHERE session = ?', 'sess-cut')).toBe(1);
      expect(() => insertSummary(db, 'sess-new', 3000, broken, project)).toThrow('interrupted');
      expect(count(db, "SELECT COUNT(*) AS n FROM session_summaries WHERE session = 'sess-new'")).toBe(0);
      expect(upsertExtract(db, 'sess-new', 4000, project, 'the extract')).toBe(true);
      expect(sessionSummaryRows(db)).toEqual([
        expect.objectContaining({ session: 'sess-new', producer: 'extract', extract: 'the extract', batches: [] }),
        expect.objectContaining({ session: 'sess-cut', producer: 'observer', batches: [expect.objectContaining({ investigated: 'first batch' })] }),
      ]);
    } finally {
      closeEvents(db);
    }
  });

  it('two processes writing at once keep every row, and a second import changes nothing', async () => {
    for (let i = 0; i < 20; i += 1) writeExtract(`sess-${String(i).padStart(2, '0')}`, `extract ${i}`, '2026-12-01T10:00:00Z');
    const db = openEvents(omcRoot)!;
    closeEvents(db);
    await Promise.all([
      runChild({ SUMMARY_TEST_MODE: 'import' }),
      runChild({ SUMMARY_TEST_MODE: 'observer', SUMMARY_TEST_PREFIX: 'observer-' }),
    ]);
    const after = openEvents(omcRoot)!;
    try {
      expect(extractRows(after)).toHaveLength(20);
      expect(summaryRows(after, 1000)).toHaveLength(50);
      expect(importExtracts(after, store, env)).toBe(0);
      expect(extractRows(after)).toHaveLength(20);
    } finally {
      closeEvents(after);
    }
  }, 60_000);

  it('two producers writing the same sessions at once: each session has one producer, and only that producer wrote it', async () => {
    const total = 100;
    await Promise.all([
      runChild({ SUMMARY_TEST_MODE: 'observer', SUMMARY_TEST_PREFIX: 'race-', SUMMARY_TEST_COUNT: String(total), SUMMARY_TEST_ORDER: 'asc' }),
      runChild({ SUMMARY_TEST_MODE: 'extract', SUMMARY_TEST_PREFIX: 'race-', SUMMARY_TEST_COUNT: String(total), SUMMARY_TEST_ORDER: 'desc' }),
    ]);
    const db = openEvents(omcRoot)!;
    try {
      const rows = sessionSummaryRows(db, { limit: 1000 });
      expect(rows).toHaveLength(total);
      for (const row of rows) {
        const written = row.batches.length > 0 ? 'observer' : 'extract';
        expect(row.producer).toBe(written);
        expect(row.batches.length + (row.extract === '' ? 0 : 1)).toBe(1);
      }
    } finally {
      closeEvents(db);
    }
  }, 60_000);

  it('two processes that open an old file at once both open it, and every session gets one record', async () => {
    writeOldFile();
    await Promise.all([
      runChild({ SUMMARY_TEST_MODE: 'observer', SUMMARY_TEST_PREFIX: 'first-', SUMMARY_TEST_COUNT: '30' }),
      runChild({ SUMMARY_TEST_MODE: 'extract', SUMMARY_TEST_PREFIX: 'second-', SUMMARY_TEST_COUNT: '30' }),
    ]);
    const db = openEvents(omcRoot)!;
    try {
      const rows = sessionSummaryRows(db, { limit: 1000 });
      expect(rows).toHaveLength(61);
      expect(count(db, "SELECT COUNT(*) AS n FROM session_summaries WHERE session = 'old-session' AND producer = 'observer'")).toBe(1);
      expect(rows.filter((row) => row.session.startsWith('second-')).every((row) => row.producer === 'extract' && row.extract !== '')).toBe(true);
      expect(summaryRows(db, 1000)).toHaveLength(31);
    } finally {
      closeEvents(db);
    }
  }, 60_000);
});
