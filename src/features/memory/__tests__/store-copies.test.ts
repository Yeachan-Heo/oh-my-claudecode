/**
 * Copies of an entry's text in the stores the purge does not change: every store the search reads finds its own unique text,
 * a place that cannot be read is named with the reason, and the search changes no file.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openFtsDatabase } from '../../../lib/fts-store.js';
import { clearWorktreeCache, getOmcRoot } from '../../../lib/worktree-paths.js';
import { createEntry } from '../entries.js';
import { registerProject } from '../projects.js';
import { MEMORY_STORES, type MemoryStore } from '../stores.js';
import {
  findEntryCopies,
  findTextCopies,
  leftTextIn,
  MAX_FILES_PER_STORE,
  MIN_LINE,
  READ_LIMIT_BYTES,
  type StoreCopy,
  uncoveredStores,
} from '../store-copies.js';

// Links need a privilege on Windows, so the link case runs on the other systems only.
const itWithLinks = process.platform === 'win32' ? it.skip : it;

const TEXT = 'Reservations keep port 8080 for the team.';
const FIRST_LINE = 'The first line states the rule for the port.';
const SECOND_LINE = 'The second line keeps the reservation for eight thousand eighty.';
const DATABASE_FILE = /\.(db|sqlite3?)$/i;
const GZIP_FILE = /\.gz$/i;

/** Stores that name only files which already exist: the test writes a file of this name when there is none yet. */
const FILE_TO_CREATE: Readonly<Record<string, string>> = {
  'decision-trail': 'decision-trail-test.tsv',
  'agent-replay': 'agent-replay-test.jsonl',
};

let base = '';
let project = '';

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-store-copies-')));
  mkdirSync(join(base, 'home'));
  vi.stubEnv('OMC_MEMORY', '1');
  vi.stubEnv('OMC_STATE_DIR', '');
  vi.stubEnv('HOME', join(base, 'home'));
  vi.stubEnv('USERPROFILE', join(base, 'home'));
  vi.stubEnv('OMC_HOME', join(base, 'omc-home'));
  clearWorktreeCache();
  project = realpathSync.native(mkdtempSync(join(base, 'project-')));
  execFileSync('git', ['init', '-q', project], { stdio: 'ignore' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

/** The store of the register with this id. */
function registered(id: string): MemoryStore {
  const store = MEMORY_STORES.find(item => item.id === id);
  if (store === undefined) throw new Error(`no store ${id} in the register`);
  return store;
}

/** The first place the store names for this project, or the file the store would create when it names none yet. */
function firstPathOf(store: MemoryStore): string {
  const [first] = store.locate(project);
  if (first !== undefined) return first;
  const name = FILE_TO_CREATE[store.id];
  if (name === undefined) throw new Error(`store ${store.id} names no place`);
  return join(getOmcRoot(project), 'state', name);
}

function existsAsFile(path: string): boolean {
  return existsSync(path) && lstatSync(path).isFile();
}

/** Writes the text where the store keeps its memory: a database row, a gzip file, a file, or a file in a folder. */
function seedStore(store: MemoryStore, text: string): void {
  const path = firstPathOf(store);
  if (DATABASE_FILE.test(path)) {
    const database = openFtsDatabase(path);
    try {
      if (store.id === 'events-session-summaries') {
        database.db.exec('CREATE TABLE IF NOT EXISTS summaries (investigated TEXT)');
        database.db.prepare('INSERT INTO summaries (investigated) VALUES (?)').run(text);
      } else {
        database.db.exec('CREATE TABLE IF NOT EXISTS notes (body TEXT)');
        database.db.prepare('INSERT INTO notes (body) VALUES (?)').run(text);
      }
    } finally {
      database.close();
    }
    return;
  }
  if (existsAsFile(path) || extname(path) !== '') {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, GZIP_FILE.test(path) ? gzipSync(`${text}\n`) : `${text}\n`);
    return;
  }
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'seed.txt'), `${text}\n`);
}

/** One line of a long text: unique, and at least MIN_LINE characters. */
function lineOf(index: number): string {
  return `Line ${index}: the reservation for port ${8000 + index} is kept for the team.`;
}

/** The copies of a body in one store, searched with a title that is not a copy of anything. */
function copiesIn(storeId: string, body: string): StoreCopy[] {
  return findTextCopies(project, { title: 'Port', body }).copies.filter(copy => copy.storeId === storeId);
}

/** Git with a fixed identity, given in the environment. */
function gitIn(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

/** Writes a file at the first place of a store, creating its folder. */
function writeAt(store: MemoryStore, content: string | Buffer): string {
  const path = firstPathOf(store);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

describe('copies of an entry in the other stores', () => {
  it('finds a unique text in every store the search reads', () => {
    const searched = MEMORY_STORES.filter(store => store.content && store.purge.kind === 'no' && store.id !== 'claude-notes');

    for (const store of searched) {
      const text = `UNIQUE-TEXT-OF-${store.id}-IN-THE-SEARCH`;
      seedStore(store, text);
      const copies = findTextCopies(project, { title: '', body: text }).copies;
      expect(copies, store.id).toContainEqual(expect.objectContaining({ storeId: store.id, match: 'exact' }));
    }
  });

  it('names no store the register marks as holding text without a search rule', () => {
    expect(uncoveredStores()).toEqual([]);
  });

  it('stops the check when a store is added to the register without a search rule', () => {
    const added: MemoryStore = { ...registered('notepad'), id: 'new-store' };

    expect(uncoveredStores([...MEMORY_STORES, added])).toEqual(['new-store']);
  });

  it('lists a store without a search rule as not checked, with the reason', () => {
    const added: MemoryStore = { ...registered('notepad'), id: 'new-store' };

    const found = findTextCopies(project, { title: '', body: TEXT }, { stores: [added] });

    expect(found.copies).toEqual([]);
    expect(found.unchecked).toEqual([expect.objectContaining({ storeId: 'new-store', reason: expect.stringContaining('does not read') })]);
  });

  it('lists a database that cannot be read as not checked, and still searches the other stores', () => {
    const database = firstPathOf(registered('observations'));
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, 'this is not a SQLite database\n');
    seedStore(registered('notepad'), TEXT);

    const found = findTextCopies(project, { title: '', body: TEXT });

    expect(found.unchecked).toContainEqual(
      expect.objectContaining({ storeId: 'observations', path: database, reason: expect.stringMatching(/database/) }),
    );
    expect(found.copies.map(copy => copy.storeId)).toEqual(['notepad']);
  });

  it('reads a file up to the read limit, and lists a larger one as not checked without reading it', () => {
    const path = writeAt(registered('notepad'), Buffer.concat([Buffer.from(TEXT), Buffer.alloc(READ_LIMIT_BYTES - TEXT.length)]));
    expect(findTextCopies(project, { title: '', body: TEXT }).copies).toContainEqual(
      expect.objectContaining({ storeId: 'notepad', match: 'exact' }),
    );

    writeFileSync(path, Buffer.concat([Buffer.from(TEXT), Buffer.alloc(READ_LIMIT_BYTES + 1 - TEXT.length)]));
    const found = findTextCopies(project, { title: '', body: TEXT });

    expect(found.copies.filter(copy => copy.storeId === 'notepad')).toEqual([]);
    expect(found.unchecked).toContainEqual(
      expect.objectContaining({ storeId: 'notepad', path, reason: expect.stringContaining('read limit') }),
    );
  });

  it('searches inside a gzip file, and lists one whose decompressed text is over the read limit as not checked', () => {
    const folder = firstPathOf(registered('transcripts'));
    mkdirSync(folder, { recursive: true });
    const archive = join(folder, 'session.jsonl.gz');
    writeFileSync(archive, gzipSync(`${JSON.stringify({ text: TEXT })}\n`));
    const bomb = join(folder, 'bomb.jsonl.gz');
    writeFileSync(bomb, gzipSync(Buffer.alloc(READ_LIMIT_BYTES + 1)));

    const found = findTextCopies(project, { title: '', body: TEXT });

    expect(found.copies).toContainEqual(expect.objectContaining({ storeId: 'transcripts', path: archive, match: 'exact' }));
    expect(found.unchecked).toContainEqual(
      expect.objectContaining({ storeId: 'transcripts', path: bomb, reason: expect.stringContaining('read limit') }),
    );
  });

  it('finds the text inside a JSON line, where its quotes and line breaks are escaped', () => {
    const body = 'He wrote "keep port 8080".\nThe second line keeps the rule.';
    writeAt(registered('notepad'), `${JSON.stringify({ text: body })}\n`);

    expect(findTextCopies(project, { title: 'Port', body }).copies).toContainEqual(
      expect.objectContaining({ storeId: 'notepad', match: 'exact' }),
    );
  });

  it('counts one line of the text as a partial copy, and a text that shares no line and no words with the entry as no copy', () => {
    const body = `${FIRST_LINE}\n${SECOND_LINE}`;
    expect(SECOND_LINE.length).toBeGreaterThanOrEqual(MIN_LINE);
    const path = writeAt(registered('notepad'), `A note about ports.\n${SECOND_LINE}\n`);

    expect(findTextCopies(project, { title: 'Port', body }).copies).toContainEqual(
      expect.objectContaining({ storeId: 'notepad', match: 'partial' }),
    );

    writeFileSync(path, 'Ports are reserved by the team, as the summary says.\n');
    expect(findTextCopies(project, { title: 'Port', body }).copies.filter(copy => copy.storeId === 'notepad')).toEqual([]);
  });

  itWithLinks('names a link as not checked and does not read what it points to', () => {
    const path = firstPathOf(registered('notepad'));
    const outside = join(base, 'outside.md');
    writeFileSync(outside, `${TEXT}\n`);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(outside, path);

    const found = findTextCopies(project, { title: '', body: TEXT });

    expect(found.copies.filter(copy => copy.storeId === 'notepad')).toEqual([]);
    expect(found.unchecked).toContainEqual(expect.objectContaining({ storeId: 'notepad', path, reason: expect.stringContaining('link') }));
    expect(readFileSync(outside, 'utf8')).toBe(`${TEXT}\n`);
  });

  it('changes no file while it searches, and a search that stopped at one place gives the full result when repeated', () => {
    seedStore(registered('notepad'), TEXT);
    const notepad = firstPathOf(registered('notepad'));
    const database = firstPathOf(registered('observations'));
    mkdirSync(dirname(database), { recursive: true });
    writeFileSync(database, 'garbage, not a database\n');
    const before = [readFileSync(notepad, 'utf8'), readFileSync(database, 'utf8')];

    const first = findTextCopies(project, { title: '', body: TEXT });

    expect([readFileSync(notepad, 'utf8'), readFileSync(database, 'utf8')]).toEqual(before);
    expect(first.copies.map(copy => copy.storeId)).toEqual(['notepad']);
    expect(first.unchecked.map(place => place.storeId)).toContain('observations');

    rmSync(database);
    seedStore(registered('observations'), TEXT);
    const second = findTextCopies(project, { title: '', body: TEXT });

    expect(second.unchecked.filter(place => place.storeId === 'observations')).toEqual([]);
    expect(second.copies.map(copy => copy.storeId)).toEqual(expect.arrayContaining(['notepad', 'observations']));
  });

  it('finds the copies of a stored entry by its text, and lists the stores as not checked when the entry is gone', () => {
    const id = createEntry(project, { title: 'Port rule', body: TEXT }).id;
    seedStore(registered('notepad'), TEXT);

    expect(findEntryCopies(project, id).copies).toContainEqual(expect.objectContaining({ storeId: 'notepad', match: 'exact' }));

    const gone = findEntryCopies(project, 'missing-entry.md');
    expect(gone.copies).toEqual([]);
    expect(gone.unchecked).toEqual([expect.objectContaining({ storeId: 'all stores', path: project })]);
  });

  it('finds a copy in the store of another worktree of the project', () => {
    gitIn(project, ['commit', '--allow-empty', '-q', '-m', 'init']);
    const worktree = join(base, 'linked-worktree');
    gitIn(project, ['worktree', 'add', '-q', '-b', 'feature', worktree]);
    registerProject(project);
    registerProject(worktree);
    const id = createEntry(project, { title: 'Port rule', body: TEXT }).id;
    const notes = registered('notepad').locate(worktree)[0];
    if (notes === undefined) throw new Error('the notepad store names no place for the worktree');
    mkdirSync(dirname(notes), { recursive: true });
    writeFileSync(notes, `${TEXT}\n`);

    expect(findEntryCopies(project, id).copies).toContainEqual(expect.objectContaining({ storeId: 'notepad', match: 'exact', path: notes }));
  });

  it('reads at most MAX_FILES_PER_STORE files of a store, and lists the file past the limit as not checked', () => {
    expect(MAX_FILES_PER_STORE).toBe(5000);
    const folder = firstPathOf(registered('notepad'));
    mkdirSync(folder, { recursive: true });
    // The names sort by number: the first 5000 files are walked, and the 5001st is the one left out.
    for (let index = 0; index <= MAX_FILES_PER_STORE; index++) {
      const copy = index === 0 || index === MAX_FILES_PER_STORE;
      writeFileSync(join(folder, `f${String(index).padStart(4, '0')}.md`), copy ? `${TEXT}\n` : 'x\n');
    }

    const found = findTextCopies(project, { title: '', body: TEXT });

    expect(found.copies.filter(copy => copy.storeId === 'notepad').map(copy => copy.path)).toEqual([join(folder, 'f0000.md')]);
    const lines = found.unchecked.filter(place => place.storeId === 'notepad');
    expect(lines).toEqual([expect.objectContaining({
      path: join(folder, `f${MAX_FILES_PER_STORE}.md`),
      reason: `more than ${MAX_FILES_PER_STORE} files: the rest is not read`,
    })]);
  }, 60_000);

  it('leaves out the paths the purge changes in this run, so a copy it removes is not named as left behind', () => {
    const id = createEntry(project, { title: 'Port rule', body: TEXT }).id;
    const notes = writeAt(registered('notepad'), `${TEXT}\n`);

    const found = findEntryCopies(project, id, 'project', [notes]);

    expect(found.copies.filter(copy => copy.storeId === 'notepad')).toEqual([]);
    expect(found.unchecked.filter(place => place.storeId === 'notepad')).toEqual([]);
  });

  it('names a copy of a text shorter than MIN_LINE as a possible copy, not as a copy of the whole text', () => {
    const short = 'Use pnpm.';
    expect(short.length).toBeLessThan(MIN_LINE);
    seedStore(registered('notepad'), short);

    const copies = findTextCopies(project, { title: '', body: short }).copies.filter(copy => copy.storeId === 'notepad');

    expect(copies).toEqual([expect.objectContaining({ match: 'partial' })]);
  });

  it('names a summary or a reworded text that keeps most of the words of the entry as a possible copy', () => {
    const body = `${FIRST_LINE}\n${SECOND_LINE}`;
    writeAt(registered('notepad'), 'The port rule: the first line states it; the second keeps the reservation.\n');

    expect(findTextCopies(project, { title: 'Port', body }).copies).toContainEqual(
      expect.objectContaining({ storeId: 'notepad', match: 'similar' }),
    );
  });

  it('names a text that keeps fewer than half of the words of the entry as no copy', () => {
    const body = `${FIRST_LINE}\n${SECOND_LINE}`;
    writeAt(registered('notepad'), 'Port 8080 stays reserved for the team.\n');

    expect(findTextCopies(project, { title: 'Port', body }).copies.filter(copy => copy.storeId === 'notepad')).toEqual([]);
  });

  it('names a summary in a database row as a possible copy', () => {
    const body = `${FIRST_LINE}\n${SECOND_LINE}`;
    seedStore(registered('observations'), 'The port rule: the first line states it; the second keeps the reservation.');

    expect(findTextCopies(project, { title: 'Port', body }).copies).toContainEqual(
      expect.objectContaining({ storeId: 'observations', match: 'similar' }),
    );
  });

  it('lists the files the read budget does not reach as one line for the store, with the budget it was given', () => {
    const folder = firstPathOf(registered('notepad'));
    mkdirSync(folder, { recursive: true });
    const read = join(folder, 'a.md');
    const notRead = [join(folder, 'b.md'), join(folder, 'c.md')];
    writeFileSync(read, `${TEXT}\n`);
    writeFileSync(notRead[0], `${'x'.repeat(100)}\n`);
    writeFileSync(notRead[1], `${'y'.repeat(100)}\n`);

    const found = findTextCopies(project, { title: '', body: TEXT }, { readBudget: 100 });

    expect(found.copies.filter(copy => copy.storeId === 'notepad').map(copy => copy.path)).toEqual([read]);
    const lines = found.unchecked.filter(place => place.storeId === 'notepad');
    expect(lines).toEqual([expect.objectContaining({ path: notRead[0], reason: expect.stringContaining('read budget') })]);
    expect(lines[0]?.reason).toContain('2 file(s) not read');
  });

  it('does not read a database write-ahead file on its own, so a large one is not listed as not checked', () => {
    const folder = firstPathOf(registered('notepad'));
    mkdirSync(folder, { recursive: true });
    const wal = join(folder, 'notes.db-wal');
    writeFileSync(wal, Buffer.alloc(READ_LIMIT_BYTES + 1));

    expect(findTextCopies(project, { title: '', body: TEXT }).unchecked.filter(place => place.path === wal)).toEqual([]);
  });

  it('finds a long entry whose whole text is one row of a database', () => {
    const body = Array.from({ length: 600 }, (_, index) => lineOf(index)).join('\n');
    seedStore(registered('observations'), body);

    expect(findTextCopies(project, { title: '', body }).copies).toContainEqual(
      expect.objectContaining({ storeId: 'observations', match: 'exact' }),
    );
  });

  it('finds one line of a long entry in a database, where the search asks past its first query of needles', () => {
    const body = Array.from({ length: 600 }, (_, index) => lineOf(index)).join('\n');
    seedStore(registered('observations'), lineOf(599));

    expect(findTextCopies(project, { title: '', body }).copies).toContainEqual(
      expect.objectContaining({ storeId: 'observations', match: 'partial' }),
    );
  });

  it('gives a line of a text file its number and its text without the line break, at LF and CRLF ends', () => {
    const body = `${FIRST_LINE}\n${SECOND_LINE}`;

    writeAt(registered('notepad'), `Intro line.\n${SECOND_LINE}\nLast line.\n`);
    expect(copiesIn('notepad', body)).toEqual([
      expect.objectContaining({ match: 'partial', rows: [{ kind: 'line', line: 2, text: SECOND_LINE }] }),
    ]);

    writeAt(registered('notepad'), `${FIRST_LINE}\r\nIntro line.\r\n${SECOND_LINE}\r\n`);
    expect(copiesIn('notepad', body)).toEqual([
      expect.objectContaining({
        match: 'partial',
        rows: [
          { kind: 'line', line: 1, text: FIRST_LINE },
          { kind: 'line', line: 3, text: SECOND_LINE },
        ],
      }),
    ]);
  });

  it('gives a row of a database its table, rowid, column and text', () => {
    seedStore(registered('observations'), TEXT);

    expect(copiesIn('observations', TEXT)).toEqual([
      expect.objectContaining({ match: 'exact', rows: [{ kind: 'row', table: 'notes', rowid: 1, column: 'body', text: TEXT }] }),
    ]);
  });

  it('gives no rows to a gzip file, whose lines are not in the file the purge changes', () => {
    const folder = firstPathOf(registered('transcripts'));
    mkdirSync(folder, { recursive: true });
    const archive = join(folder, 'session.jsonl.gz');
    writeFileSync(archive, gzipSync(`${TEXT}\n`));

    expect(copiesIn('transcripts', TEXT)).toEqual([
      expect.objectContaining({ path: archive, match: 'exact', rows: [] }),
    ]);
  });

  it('gives no row for a table without a rowid, and names the rows of a table with one in the same database', () => {
    const path = firstPathOf(registered('observations'));
    mkdirSync(dirname(path), { recursive: true });
    const database = openFtsDatabase(path);
    try {
      database.db.exec('CREATE TABLE keyed (k TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID');
      database.db.prepare('INSERT INTO keyed (k, body) VALUES (?, ?)').run('a', TEXT);
      database.db.exec('CREATE TABLE notes (body TEXT)');
      database.db.prepare('INSERT INTO notes (body) VALUES (?)').run(TEXT);
    } finally {
      database.close();
    }

    expect(copiesIn('observations', TEXT)).toEqual([
      expect.objectContaining({ match: 'exact', rows: [{ kind: 'row', table: 'notes', rowid: 1, column: 'body', text: TEXT }] }),
    ]);
  });

  it('gives no row where the purge cannot name one: a column named rowid, a virtual table, or the tables of its index', () => {
    const path = firstPathOf(registered('observations'));
    mkdirSync(dirname(path), { recursive: true });
    const database = openFtsDatabase(path);
    try {
      database.db.exec('CREATE TABLE shadowed (rowid TEXT, body TEXT)');
      database.db.prepare('INSERT INTO shadowed (rowid, body) VALUES (?, ?)').run('a', TEXT);
      database.db.exec('CREATE VIRTUAL TABLE docs USING fts5(body)');
      database.db.prepare('INSERT INTO docs (body) VALUES (?)').run(TEXT);
    } finally {
      database.close();
    }

    expect(copiesIn('observations', TEXT)).toEqual([expect.objectContaining({ match: 'exact', rows: [] })]);
  });

  it('gives no row to a copy whose text spans short lines, since no line of the file holds the text', () => {
    const body = 'Use pnpm for the team.\nRun it twice a day.';
    writeAt(registered('notepad'), `${body}\n`);

    expect(copiesIn('notepad', body)).toEqual([expect.objectContaining({ match: 'exact', rows: [] })]);
  });

  it('names a short line of the text that is left in a file, by its number, and nothing once no line of the text is there', () => {
    const pin = 'PIN: 4711-8812';
    const text = { title: '', body: `Use the long rule for the team.\n${pin}` };
    const notes = writeAt(registered('notepad'), `Intro line.\n${pin}\n`);
    const copy: StoreCopy = { storeId: 'notepad', path: notes, match: 'partial', rows: [] };

    expect(leftTextIn(copy, text)).toEqual([{ place: 'line 2', text: pin }]);

    writeFileSync(notes, 'Intro line.\n');
    expect(leftTextIn(copy, text)).toEqual([]);
  });

  it('names a short line of the text that is left in a database table, and nothing for a file that is gone', () => {
    const pin = 'PIN: 4711-8812';
    seedStore(registered('observations'), `Keep ${pin} with the rule.`);
    const database = firstPathOf(registered('observations'));
    const copy: StoreCopy = { storeId: 'observations', path: database, match: 'partial', rows: [] };

    expect(leftTextIn(copy, { title: '', body: `Use the long rule.\n${pin}` })).toEqual([{ place: 'table notes', text: pin }]);
    expect(leftTextIn({ ...copy, path: join(base, 'gone.md') }, { title: '', body: pin })).toEqual([]);
  });

  it('names a short line of the text in a file only as a whole word, so the line ts is not found in tests', () => {
    const notes = writeAt(registered('notepad'), 'The tests are green.\nts\n');
    const copy: StoreCopy = { storeId: 'notepad', path: notes, match: 'partial', rows: [] };

    expect(leftTextIn(copy, { title: '', body: 'Use the long rule for the team.\nts' })).toEqual([{ place: 'line 2', text: 'ts' }]);
  });

  it('names a short line of the text in a database row only as a whole word', () => {
    seedStore(registered('observations'), 'The tests are green.');
    const database = firstPathOf(registered('observations'));
    const copy: StoreCopy = { storeId: 'observations', path: database, match: 'partial', rows: [] };
    const text = { title: '', body: 'Use the long rule.\nts' };

    expect(leftTextIn(copy, text)).toEqual([]);

    seedStore(registered('observations'), 'Run ts here.');
    expect(leftTextIn(copy, text)).toEqual([{ place: 'table notes', text: 'ts' }]);
  });

  it('names a short line that a JSON line holds after a line break escape, since the escape ends the word before it', () => {
    const pin = 'PIN: 4711-8812';
    const replay = writeAt(registered('agent-replay'), '{"text":"Deploy the long rule for the team branch."}\n{"text":"Remember:\\nPIN: 4711-8812"}\n');
    const copy: StoreCopy = { storeId: 'agent-replay', path: replay, match: 'partial', rows: [] };

    expect(leftTextIn(copy, { title: '', body: `Use the long rule.\n${pin}` })).toEqual([{ place: 'line 2', text: pin }]);
  });

  it('names a short line beside Japanese text without a space, since such a script needs none', () => {
    const notes = writeAt(registered('notepad'), '必ずポートは8080を使う\n4711-8812です\n');
    const copy: StoreCopy = { storeId: 'notepad', path: notes, match: 'partial', rows: [] };
    const text = { title: '', body: 'Use the long rule.\nポートは8080\n4711-8812' };

    expect(leftTextIn(copy, text)).toEqual([
      { place: 'line 1', text: 'ポートは8080' },
      { place: 'line 2', text: '4711-8812' },
    ]);
  });

  it('finds a short word in a database table on a page past the first one of its rows', () => {
    const path = firstPathOf(registered('observations'));
    mkdirSync(dirname(path), { recursive: true });
    const database = openFtsDatabase(path);
    try {
      database.db.exec('CREATE TABLE notes (body TEXT)');
      const insert = database.db.prepare('INSERT INTO notes (body) VALUES (?)');
      for (let index = 0; index < 1200; index += 1) insert.run('The tests are green.');
      insert.run('Run ts here.');
    } finally {
      database.close();
    }
    const copy: StoreCopy = { storeId: 'observations', path, match: 'partial', rows: [] };

    expect(leftTextIn(copy, { title: '', body: 'Use the long rule.\nts' })).toEqual([{ place: 'table notes', text: 'ts' }]);
  });

  it('names a line of the title that a file still holds, and a title inside a longer word is not that line', () => {
    const notes = writeAt(registered('notepad'), 'Billing rules are kept.\nBilling rule\n');
    const copy: StoreCopy = { storeId: 'notepad', path: notes, match: 'partial', rows: [] };

    expect(leftTextIn(copy, { title: 'Billing rule', body: 'Use the long rule for the team.' })).toEqual([
      { place: 'line 2', text: 'Billing rule' },
    ]);
  });

  it('gives the rows of a possible copy that keeps most of the words of the entry, in a file and in a database', () => {
    const body = `${FIRST_LINE}\n${SECOND_LINE}`;
    const summary = 'The port rule: the first line states it; the second keeps the reservation.';

    writeAt(registered('notepad'), `Intro line.\n${summary}\n`);
    expect(copiesIn('notepad', body)).toEqual([
      expect.objectContaining({ match: 'similar', rows: [{ kind: 'line', line: 2, text: summary }] }),
    ]);

    seedStore(registered('observations'), summary);
    expect(copiesIn('observations', body)).toEqual([
      expect.objectContaining({ match: 'similar', rows: [{ kind: 'row', table: 'notes', rowid: 1, column: 'body', text: summary }] }),
    ]);
  });

  it('finds the text of a summary row and of an extract in the events database once each, under events-session-summaries', () => {
    const summary = 'Investigated the port table of the events database and its summary rows.';
    const extract = 'The extract keeps the reservation of port 9090 for the build team.';
    const database = firstPathOf(registered('events-session-summaries'));
    mkdirSync(dirname(database), { recursive: true });
    const events = openFtsDatabase(database);
    try {
      events.db.exec('CREATE TABLE summaries (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, ts INTEGER NOT NULL, investigated TEXT NOT NULL, learned TEXT NOT NULL, completed TEXT NOT NULL, notes TEXT NOT NULL)');
      events.db.exec("CREATE TABLE session_summaries (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL UNIQUE, producer TEXT NOT NULL, checkout TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL, extract TEXT NOT NULL DEFAULT '', deleted_at INTEGER)");
      events.db.prepare("INSERT INTO summaries (session, ts, investigated, learned, completed, notes) VALUES ('sess-1', 1000, ?, '', '', '')").run(summary);
      events.db.prepare("INSERT INTO session_summaries (session, producer, ts, extract) VALUES ('sess-2', 'extract', 2000, ?)").run(extract);
    } finally {
      events.close();
    }

    const summaryCopies = findTextCopies(project, { title: '', body: summary }).copies;
    expect(summaryCopies).toEqual([
      expect.objectContaining({ storeId: 'events-session-summaries', path: database, match: 'exact', rows: [{ kind: 'row', table: 'summaries', rowid: 1, column: 'investigated', text: summary }] }),
    ]);

    const extractCopies = findTextCopies(project, { title: '', body: extract }).copies;
    expect(extractCopies).toEqual([
      expect.objectContaining({ storeId: 'events-session-summaries', path: database, match: 'exact', rows: [{ kind: 'row', table: 'session_summaries', rowid: 1, column: 'extract', text: extract }] }),
    ]);
  });
});
