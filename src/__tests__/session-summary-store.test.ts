import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { importExtracts } from '../../scripts/lib/auto-memory-store.mjs';
import {
  appendEvent,
  closeEvents,
  eventsDbPath,
  insertSummary,
  openEvents,
  summaryRows,
} from '../../scripts/lib/observation-store.mjs';
// @ts-expect-error the observer is a standalone JavaScript module without a declaration file
import { IDLE_CLOSE_MS, runObserver } from '../../scripts/lib/observer.mjs';

type Db = NonNullable<ReturnType<typeof openEvents>>;
type ExtractRow = { session: string; ts: number; checkout: string; notes: string };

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

// The summaries table as the first schema wrote it: no checkout column, no origin column, no extract index.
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

// A child process that writes to the same events database as the test. It runs in its own Node process, so the two writers
// really are concurrent, and it reads everything it needs from its environment.
const CHILD = `
const env = process.env;
const { openEvents, closeEvents, insertSummary } = await import(env.SUMMARY_TEST_STORE_URL);
const { importExtracts } = await import(env.SUMMARY_TEST_IMPORT_URL);
const db = openEvents(env.SUMMARY_TEST_OMC_ROOT);
try {
  if (env.SUMMARY_TEST_MODE === 'import') {
    importExtracts(db, env.SUMMARY_TEST_STORE, env);
  } else {
    for (let i = 0; i < Number(env.SUMMARY_TEST_COUNT); i += 1) {
      insertSummary(db, 'observer-' + i, i, { investigated: 'i' + i, learned: '', completed: '', notes: '' }, env.SUMMARY_TEST_CHECKOUT);
    }
  }
} finally {
  closeEvents(db);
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

  function extractRows(db: Db): ExtractRow[] {
    return db.prepare("SELECT session, ts, checkout, notes FROM summaries WHERE origin = 'extract' ORDER BY session").all() as ExtractRow[];
  }

  function count(db: Db, sql: string, ...args: unknown[]): number {
    return (db.prepare(sql).get(...args) as { n: number }).n;
  }

  it('importing the raw extracts twice leaves the same rows, and the raw files stay', () => {
    writeExtract('sess-a', 'first extract', '2026-12-01T10:00:00Z');
    writeExtract('sess-b', 'second extract', '2026-12-02T10:00:00Z');
    const db = openEvents(omcRoot)!;
    try {
      expect(importExtracts(db, store, env)).toBe(2);
      const rows = extractRows(db);
      expect(rows).toEqual([
        { session: 'sess-a', ts: Math.trunc(statSync(join(store, 'raw', 'sess-a.md')).mtimeMs), checkout: project, notes: 'first extract' },
        { session: 'sess-b', ts: Math.trunc(statSync(join(store, 'raw', 'sess-b.md')).mtimeMs), checkout: '', notes: 'second extract' },
      ]);
      expect(importExtracts(db, store, env)).toBe(0);
      expect(extractRows(db)).toEqual(rows);
    } finally {
      closeEvents(db);
    }
    expect(readFileSync(join(store, 'raw', 'sess-a.md'), 'utf8')).toBe('first extract');
    expect(readFileSync(join(store, 'raw', 'sess-b.md'), 'utf8')).toBe('second extract');
  });

  it('a changed extract replaces the row of its session, so a session keeps one extract', () => {
    writeExtract('sess-a', 'version one', '2026-12-01T10:00:00Z');
    const db = openEvents(omcRoot)!;
    try {
      importExtracts(db, store, env);
      writeExtract('sess-a', 'version two', '2026-12-03T10:00:00Z');
      expect(importExtracts(db, store, env)).toBe(1);
      expect(extractRows(db).map((row) => row.notes)).toEqual(['version two']);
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

  it('the observer skips a session that was ever off-record, and stores the checkout with each summary', async () => {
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
    const after = openEvents(omcRoot)!;
    try {
      expect(count(after, "SELECT COUNT(*) AS n FROM summaries WHERE session = 'obs-off'")).toBe(0);
      expect(count(after, "SELECT COUNT(*) AS n FROM observations WHERE session = 'obs-off'")).toBe(0);
      expect(count(after, "SELECT COUNT(*) AS n FROM events WHERE session = 'obs-off'")).toBe(0);
      expect(summaryRows(after, 10).map((row) => [row.session, row.investigated])).toEqual([['obs-on', 'looked']]);
      expect(count(after, "SELECT COUNT(*) AS n FROM summaries WHERE session = 'obs-on' AND checkout = ?", project)).toBe(1);
    } finally {
      closeEvents(after);
    }
  });

  it('a database from before the summary columns opens with its rows, and the new writers work on it', () => {
    const file = eventsDbPath(omcRoot);
    mkdirSync(dirname(file), { recursive: true });
    const old = new RawDatabase(file);
    try {
      old.exec(OLD_SUMMARIES);
    } finally {
      old.close();
    }
    writeExtract('sess-a', 'extract on the old file', '2026-12-01T10:00:00Z');
    const db = openEvents(omcRoot)!;
    try {
      expect(summaryRows(db, 10)).toEqual([
        { id: 1, session: 'old-session', ts: 1700000000000, investigated: 'old investigated', learned: 'old learned', completed: 'old completed', notes: 'old notes' },
      ]);
      insertSummary(db, 'new-session', 1700000001000, { investigated: 'i', learned: '', completed: '', notes: '' }, project);
      expect(summaryRows(db, 10).map((row) => row.session)).toEqual(['new-session', 'old-session']);
      expect(importExtracts(db, store, env)).toBe(1);
      expect(extractRows(db)).toHaveLength(1);
    } finally {
      closeEvents(db);
    }
  });

  it('two processes writing at once keep every row, and a second import changes nothing', async () => {
    for (let i = 0; i < 20; i += 1) writeExtract(`sess-${String(i).padStart(2, '0')}`, `extract ${i}`, '2026-12-01T10:00:00Z');
    const db = openEvents(omcRoot)!;
    closeEvents(db);
    const childEnv = (mode: string) => ({
      ...process.env,
      ...env,
      SUMMARY_TEST_MODE: mode,
      SUMMARY_TEST_STORE_URL: new URL('../../scripts/lib/observation-store.mjs', import.meta.url).href,
      SUMMARY_TEST_IMPORT_URL: new URL('../../scripts/lib/auto-memory-store.mjs', import.meta.url).href,
      SUMMARY_TEST_OMC_ROOT: omcRoot,
      SUMMARY_TEST_STORE: store,
      SUMMARY_TEST_COUNT: '50',
      SUMMARY_TEST_CHECKOUT: project,
    });
    const children = ['import', 'insert'].map((mode) =>
      run(process.execPath, ['--input-type=module', '-e', CHILD], { env: childEnv(mode) }));
    await Promise.all(children);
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
});
