/**
 * The reverie export: a round trip (import, change, export, read), the same database under another name or through a link, an
 * interrupted export, a project that cannot be read, the rows the import wrote when the user or the reverie database changed them, an
 * accepted copy imported again, and the wiki claims that the copy leaves out.
 * The schema has the foreign keys of reverie's migrations. The original database is compared byte for byte before and after each run.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runClaimWrite } from '../../../hooks/wiki/claims.js';
import { getWikiDir, readAllPages, writePage } from '../../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../../../hooks/wiki/types.js';
import { attachEvidence } from '../../../hooks/wiki/wiki-evidence.js';
import { openFtsDatabase } from '../../../lib/fts-store.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { globalWikiOf } from '../../memory/global.js';
import { registerProject } from '../../memory/projects.js';
import { readReverieDb } from '../reverie-db.js';
import { exportReverieCopy, type ReverieExportReport, ReverieExportError } from '../reverie-export.js';
import { importReverieDb } from '../reverie-import.js';

const A1_SQL = '2026-01-02 03:04:05';
const A1_ISO = '2026-01-02T03:04:05.000Z';
const A2_SQL = '2026-01-03 03:04:05';
const A2_ISO = '2026-01-03T03:04:05.000Z';
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE', 'OMC_MEMORY', 'OMC_MEMORY_GUARD', 'OMC_WIKI_HISTORY', 'OMC_PRIVATE_TAGS', 'OMC_EMBED_URL', 'OMC_WIKI_CLAIMS'] as const;
/** A fact with an excluded tag, and a replacement of a1 that the import leaves out. */
const EXCLUDED_SUCCESSOR_SQL = `INSERT INTO facts (id, content, content_hash, subtype, source, confidence, valid_from, created_at, tags)
  VALUES ('a3', 'Gamma successor', 'hash-a3', 'project', 'test', 0.9, '2026-01-04 03:04:05', '2026-01-04 03:04:05', '["indeks"]');
UPDATE facts SET superseded_by = 'a3' WHERE id = 'a1';`;

/**
 * The table shapes of schema version 5, with the foreign keys of reverie's migrations: a fact may be replaced by another fact, and the
 * links of a removed fact or episode go with it.
 */
const SCHEMA = `
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
INSERT INTO schema_migrations (version, name, applied_at) VALUES (5, 'test', '2026-01-01 00:00:00');
CREATE TABLE facts (
  id TEXT PRIMARY KEY, content TEXT NOT NULL, embedding BLOB, content_hash TEXT NOT NULL, subtype TEXT,
  source TEXT DEFAULT 'inferred', confidence REAL DEFAULT 1.0, valid_from TEXT, superseded_by TEXT REFERENCES facts(id),
  created_at TEXT, accessed_at TEXT, tags TEXT
);
CREATE TABLE episodes (
  id TEXT PRIMARY KEY, situation TEXT, action TEXT, outcome TEXT, preemptive TEXT, embedding BLOB,
  content_hash TEXT NOT NULL, created_at TEXT, accessed_at TEXT, tags TEXT
);
CREATE TABLE entities (id TEXT PRIMARY KEY, name TEXT NOT NULL, entity_type TEXT NOT NULL, embedding BLOB, created_at TEXT);
CREATE TABLE entity_mentions (memory_id TEXT NOT NULL, entity_id TEXT NOT NULL, role TEXT);
CREATE TABLE memory_edges (src_id TEXT NOT NULL, dst_id TEXT NOT NULL, edge_type TEXT NOT NULL, weight REAL, created_at TEXT);
CREATE TABLE fact_episode_links (
  fact_id TEXT REFERENCES facts(id) ON DELETE CASCADE,
  episode_id TEXT REFERENCES episodes(id) ON DELETE CASCADE,
  link_type TEXT DEFAULT 'evidence',
  PRIMARY KEY (fact_id, episode_id)
);
`;

let home: string;
let project: string;
let saved: Record<string, string | undefined>;
const scratch: string[] = [];

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-reverie-export-home-')));
  project = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-reverie-export-project-')));
  process.env.OMC_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.OMC_MEMORY;
  delete process.env.OMC_MEMORY_GUARD;
  delete process.env.OMC_WIKI_HISTORY;
  delete process.env.OMC_PRIVATE_TAGS;
  delete process.env.OMC_EMBED_URL;
  delete process.env.OMC_WIKI_CLAIMS;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(prefix = 'omc-reverie-export-work-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

/** A reverie database at schema version 5 with two facts, both with a vector. */
function createOriginal(path: string): void {
  const handle = openFtsDatabase(path, 'DELETE');
  try {
    handle.db.exec(SCHEMA);
    const insert = handle.db.prepare(
      'INSERT INTO facts (id, content, content_hash, subtype, source, confidence, valid_from, created_at, embedding, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run('a1', 'Alpha fact text', 'hash-a1', 'project', 'test', 0.9, A1_SQL, A1_SQL, Buffer.from([1]), '[]');
    insert.run('a2', 'Beta fact text', 'hash-a2', 'project', 'test', 0.9, A2_SQL, A2_SQL, Buffer.from([2]), '[]');
  } finally {
    handle.close();
  }
}

/** Runs SQL on the database, as a change made in reverie after an import. */
function withOriginal(path: string, sql: string): void {
  const handle = openFtsDatabase(path, 'DELETE');
  try {
    handle.db.exec(sql);
  } finally {
    handle.close();
  }
}

function omcPage(filename: string, title: string, text: string): WikiPage {
  return {
    filename,
    frontmatter: {
      title,
      tags: [],
      created: '2026-02-20T10:00:00.000Z',
      updated: '2026-02-20T10:00:00.000Z',
      sources: [],
      links: [],
      category: 'reference',
      confidence: 'medium',
      schemaVersion: WIKI_SCHEMA_VERSION,
      origin: 'owner',
    },
    content: text,
  };
}

function episodePage(filename: string, title: string, text: string): WikiPage {
  const page = omcPage(filename, title, text);
  return { ...page, frontmatter: { ...page.frontmatter, tags: ['type:episode'] } };
}

function libraryDir(): string {
  return getWikiDir(globalWikiOf(project));
}

/** The library page an import wrote for a reverie id. */
function pageOf(id: string): WikiPage {
  const page = readAllPages(globalWikiOf(project)).find((candidate) => candidate.frontmatter.imported_from?.id === id);
  if (page === undefined) throw new Error(`the page of ${id} is missing`);
  return page;
}

/** Writes the page with another text; the frontmatter the import wrote is kept. */
function editPage(page: WikiPage, content: string): void {
  writePage(globalWikiOf(project), { ...page, content });
}

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The digest the export reports for a database: SHA-256 of the file and of each file beside it (log and journal). */
function digestOf(path: string): string {
  const hash = createHash('sha256');
  for (const suffix of ['', '-wal', '-journal']) {
    const file = `${path}${suffix}`;
    hash.update(`${suffix} ${existsSync(file) ? sha256Of(file) : 'none'}\n`);
  }
  return hash.digest('hex');
}

/** The code of the refusal or failure the function throws, or null when it does not throw. */
function failureCodeOf(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof ReverieExportError ? error.code : `other: ${String(error)}`;
  }
}

function importOnce(dbPath: string, excludeTags: string[] = []): ReturnType<typeof importReverieDb> {
  return importReverieDb({ projectRoot: project, dbPath, apply: true, verify: false, excludeTags });
}

function exportOnce(original: string, out: string, since: Date | null = null): ReverieExportReport {
  return exportReverieCopy({ projectRoot: project, dbPath: original, outPath: out, since });
}

function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The rows of the database the copy must keep, sorted, so two databases with the same rows compare equal. */
function rowsOf(path: string) {
  const snapshot = readReverieDb(path);
  return {
    facts: [...snapshot.facts].sort(byId),
    episodes: [...snapshot.episodes].sort(byId),
    entities: [...snapshot.entities].sort(byId),
    edges: [...snapshot.edges].sort((a, b) => `${a.srcId}\n${a.dstId}`.localeCompare(`${b.srcId}\n${b.dstId}`)),
  };
}

/** The file names of the library pages, sorted. */
function libraryFilenames(): string[] {
  return readAllPages(globalWikiOf(project)).map((page) => page.filename).sort();
}

/** The id the reverie database holds for the fact with this text. */
function rowIdOf(path: string, content: string): string {
  const row = readReverieDb(path).facts.find((fact) => fact.content === content);
  if (row === undefined) throw new Error(`no fact has the text: ${content}`);
  return row.id;
}

describe('reverie export', () => {
  it('carries an import, a change and a new page into the copy, and leaves the original unchanged', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    const before = sha256Of(original);

    await importOnce(original);
    editPage(pageOf('a1'), 'Alpha changed text');
    writePage(globalWikiOf(project), omcPage('gamma-omc-note.md', 'Gamma omc note', 'Gamma text'));

    const report = exportOnce(original, out);

    expect(sha256Of(original)).toBe(before);
    expect(report).toMatchObject({ created: 1, updated: 1, unchanged: 1, withdrawn: 0, removed: 0, vectorsMarked: 2, skipped: [], unresolved: [] });
    expect(report.sourceSha256).toBe(digestOf(original));

    const copy = readReverieDb(out);
    const rows = new Map(copy.facts.map((row) => [row.id, row]));
    expect(rows.get('a1')?.content).toBe('Alpha changed text');
    expect(rows.get('a1')?.createdAt).toBe(A1_ISO);
    expect(rows.get('a1')?.subtype).toBe('project');
    expect(rows.get('a2')?.content).toBe('Beta fact text');
    expect(rows.get('a2')?.createdAt).toBe(A2_ISO);
    expect(copy.facts.find((row) => row.id.startsWith('omc-'))?.content).toBe('Gamma text');
    // The two changed rows have no vector; the unchanged row keeps its one.
    expect(copy.omitted.vectors).toBe(1);
  });

  it('withdraws the row of a page the user withdrew, and removes the row of a page the user deleted', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);

    const a2 = pageOf('a2');
    writePage(globalWikiOf(project), {
      ...a2,
      frontmatter: { ...a2.frontmatter, lifecycle: 'withdrawn', lifecycle_at: '2027-01-02T00:00:00.000Z', lifecycle_reason: 'test' },
    });
    const withdrawn = exportOnce(original, out);
    expect(withdrawn).toMatchObject({ withdrawn: 1, removed: 0, skipped: [] });
    expect(readReverieDb(out).facts.map((row) => row.id)).toEqual(['a1']);

    // The user deletes the page of a1: the journal still has its entry, so its row is removed.
    rmSync(join(libraryDir(), pageOf('a1').filename));
    const out2 = join(dir, 'copy-after-delete.db');
    const removed = exportOnce(original, out2);
    expect(removed).toMatchObject({ removed: 1, skipped: [] });
    expect(readReverieDb(out2).facts).toEqual([]);
  });

  it('keeps a page outside the window as it is in the copy', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);
    writePage(globalWikiOf(project), omcPage('gamma-omc-note.md', 'Gamma omc note', 'Gamma text'));

    const report = exportReverieCopy({
      projectRoot: project,
      dbPath: original,
      outPath: out,
      since: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });

    expect(report).toMatchObject({ scoped: 0, created: 0, updated: 0, vectorsMarked: 0 });
    expect(readReverieDb(out).facts.map((row) => row.content).sort()).toEqual(['Alpha fact text', 'Beta fact text']);
  });

  it('does not put back a row the reverie database no longer holds, and does not write it again', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);
    withOriginal(original, "DELETE FROM facts WHERE id = 'a2'");

    const report = exportOnce(original, out);

    expect(report).toMatchObject({ created: 0, updated: 0, skipped: [] });
    expect(readReverieDb(out).facts.map((row) => row.id)).toEqual(['a1']);
  });

  it('keeps a change made in the reverie database when OMC did not change the page', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);
    withOriginal(original, "UPDATE facts SET content = 'Alpha edited in reverie' WHERE id = 'a1'");

    const report = exportOnce(original, out);

    expect(report).toMatchObject({ updated: 0, created: 0, skipped: [] });
    expect(readReverieDb(out).facts.find((row) => row.id === 'a1')?.content).toBe('Alpha edited in reverie');
  });

  it('skips a page changed in OMC when the row also changed in the reverie database, and writes neither', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);
    withOriginal(original, "UPDATE facts SET content = 'Alpha edited in reverie' WHERE id = 'a1'");
    const page = pageOf('a1');
    editPage(page, 'Alpha OMC text');

    const report = exportOnce(original, out);

    expect(report.updated).toBe(0);
    expect(report.skipped.some((item) => item.startsWith(`${page.filename}:`))).toBe(true);
    expect(readReverieDb(out).facts.find((row) => row.id === 'a1')?.content).toBe('Alpha edited in reverie');
  });

  it('skips a page changed in OMC when its row is gone from the reverie database, and does not insert the row', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);
    withOriginal(original, "DELETE FROM facts WHERE id = 'a2'");
    const page = pageOf('a2');
    editPage(page, 'Beta OMC text');

    const report = exportOnce(original, out);

    expect(report.created).toBe(0);
    expect(report.skipped.some((item) => item.startsWith(`${page.filename}:`))).toBe(true);
    expect(readReverieDb(out).facts.map((row) => row.id)).toEqual(['a1']);
  });

  it('sets a replacement on an imported page, with the replacement added in the same copy (case A)', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);

    // The imported page sorts before the new page: its row is written first, and names a row that is not yet in the copy.
    writePage(globalWikiOf(project), omcPage('zzz-replacement.md', 'Replacement', 'Replacement text'));
    const a1 = pageOf('a1');
    writePage(globalWikiOf(project), {
      ...a1,
      frontmatter: { ...a1.frontmatter, lifecycle: 'superseded', superseded_by: 'zzz-replacement.md', lifecycle_at: '2027-01-02T00:00:00.000Z' },
    });

    const report = exportOnce(original, out);

    expect(report.unresolved).toEqual([]);
    const copy = readReverieDb(out);
    const replacement = copy.facts.find((row) => row.content === 'Replacement text');
    expect(replacement?.id.startsWith('omc-')).toBe(true);
    expect(copy.facts.find((row) => row.id === 'a1')?.supersededBy).toBe(replacement?.id);
  });

  it('keeps a row whose page is removed while a replacement still names it (case B)', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    withOriginal(original, "UPDATE facts SET superseded_by = 'a2' WHERE id = 'a1'");
    await importOnce(original);

    // a1 is replaced by a2 in the database; the user deletes the page of a2.
    rmSync(join(libraryDir(), pageOf('a2').filename));
    const report = exportOnce(original, out);

    expect(report.removed).toBe(1);
    const copy = readReverieDb(out);
    expect(copy.facts.map((row) => row.id)).toEqual(['a1']);
    expect(copy.facts[0]?.supersededBy).toBe('a2');
  });

  it('writes a replacement whose row the window leaves out, and names the row it points to (case C)', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);

    // The replacement is old, so the window leaves its row out of the copy; the replaced page changed now, so it is in the window.
    writePage(globalWikiOf(project), omcPage('zzz-replacement.md', 'Replacement', 'Replacement text'));
    const a1 = pageOf('a1');
    writePage(globalWikiOf(project), {
      ...a1,
      frontmatter: { ...a1.frontmatter, lifecycle: 'superseded', superseded_by: 'zzz-replacement.md', lifecycle_at: new Date().toISOString() },
    });

    exportOnce(original, out, new Date(Date.now() - 60_000));

    const copy = readReverieDb(out);
    const target = copy.facts.find((row) => row.id === 'a1')?.supersededBy ?? null;
    expect(target?.startsWith('omc-')).toBe(true);
    expect(copy.facts.some((row) => row.id === target)).toBe(false);
  });

  it('leaves a replacement loop of the database as it is', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    withOriginal(original, "UPDATE facts SET superseded_by = 'a2' WHERE id = 'a1'; UPDATE facts SET superseded_by = 'a1' WHERE id = 'a2';");
    await importOnce(original);

    const report = exportOnce(original, out);

    expect(report).toMatchObject({ created: 0, updated: 0, removed: 0, skipped: [] });
    const copy = readReverieDb(out);
    expect(new Map(copy.facts.map((row) => [row.id, row.supersededBy]))).toEqual(new Map([['a1', 'a2'], ['a2', 'a1']]));
  });

  it('keeps a replacement that the import left out by an excluded tag', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    withOriginal(original, EXCLUDED_SUCCESSOR_SQL);
    await importOnce(original, ['indeks']);

    const report = exportOnce(original, out);

    expect(report.skipped).toEqual([]);
    const copy = readReverieDb(out);
    expect(copy.facts.find((row) => row.id === 'a3')?.content).toBe('Gamma successor');
    expect(copy.facts.find((row) => row.id === 'a1')?.supersededBy).toBe('a3');
  });

  it('keeps the row, its links and its access time when the user renames a page', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    withOriginal(original, "UPDATE facts SET accessed_at = '2026-01-05 00:00:00' WHERE id = 'a1'; INSERT INTO memory_edges (src_id, dst_id, edge_type, weight, created_at) VALUES ('a1', 'a2', 'related', 1.0, '2026-01-02 03:04:05');");
    await importOnce(original);
    const before = readReverieDb(original);

    renameSync(join(libraryDir(), pageOf('a1').filename), join(libraryDir(), 'renamed-by-user.md'));
    const report = exportOnce(original, out);

    expect(report).toMatchObject({ removed: 0, created: 0, skipped: [] });
    const copy = readReverieDb(out);
    expect(copy.facts.find((row) => row.id === 'a1')?.accessedAt).toBe(before.facts.find((row) => row.id === 'a1')?.accessedAt);
    expect(copy.edges).toEqual(before.edges);
  });

  it('gives a copy with the same rows when the library did not change', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    withOriginal(original, "INSERT INTO memory_edges (src_id, dst_id, edge_type, weight, created_at) VALUES ('a1', 'a2', 'related', 1.0, '2026-01-02 03:04:05');");
    await importOnce(original);

    const report = exportOnce(original, out);

    expect(report).toMatchObject({ created: 0, updated: 0, removed: 0, withdrawn: 0, skipped: [] });
    expect(rowsOf(out)).toEqual(rowsOf(original));
  });

  it('does not export an episode with a repeated heading, and writes no row for it', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    writePage(globalWikiOf(project), episodePage('episode-note.md', 'Episode note', '## Situation\n\nS\n\n## Outcome\n\nFirst\n\n## Outcome\n\nSecond'));

    const report = exportOnce(original, out);

    expect(report.skipped.some((item) => item.startsWith('episode-note.md:'))).toBe(true);
    expect(readReverieDb(out).episodes).toEqual([]);
  });

  it('keeps the text before the first heading of an episode as its situation', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    writePage(globalWikiOf(project), episodePage('episode-lead.md', 'Episode lead', 'Lead line\n\n## Situation\n\nS\n\n## Outcome\n\nO'));

    const report = exportOnce(original, out);

    expect(report.skipped).toEqual([]);
    const episode = readReverieDb(out).episodes[0];
    expect(episode?.situation).toBe('Lead line\n\nS');
    expect(episode?.outcome).toBe('O');
  });

  it('leaves the empty source and confidence of a new row to the database defaults', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    writePage(globalWikiOf(project), omcPage('omc-fact.md', 'Omc fact', 'Omc fact text'));

    exportOnce(original, out);

    const row = readReverieDb(out).facts.find((fact) => fact.content === 'Omc fact text');
    expect(row?.source).toBe('inferred');
    expect(row?.confidence).toBe(1);
  });

  it('names a registered project whose folder is gone, and keeps the rows of its pages', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);

    const projectDir = scratchDir('omc-reverie-export-gone-');
    execFileSync('git', ['init', '-q'], { cwd: projectDir, windowsHide: true });
    const cwd = process.cwd();
    process.chdir(projectDir);
    clearWorktreeCache();
    try {
      registerProject(projectDir);
    } finally {
      process.chdir(cwd);
      clearWorktreeCache();
    }
    rmSync(projectDir, { recursive: true, force: true });
    // The page of a1 is gone from the library. The project folder is missing, so its pages cannot be seen and no row is removed.
    rmSync(join(libraryDir(), pageOf('a1').filename));

    const report = exportOnce(original, out);

    expect(report.skipped.some((item) => item.includes(projectDir))).toBe(true);
    expect(report.removed).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(readReverieDb(out).facts.map((row) => row.id)).toEqual(['a1', 'a2']);
  });

  it('refuses an output with a log beside it, and leaves that file alone', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    writeFileSync(`${out}-wal`, 'stale');

    expect(failureCodeOf(() => exportOnce(original, out))).toBe('refused');
    expect(existsSync(out)).toBe(false);
    expect(readFileSync(`${out}-wal`, 'utf8')).toBe('stale');
  });

  it('refuses an output that exists, and an output that names the database itself, through a name or a link', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    createOriginal(original);
    const before = sha256Of(original);

    const existing = join(dir, 'existing.db');
    writeFileSync(existing, 'keep me');
    expect(failureCodeOf(() => exportOnce(original, existing))).toBe('refused');
    expect(readFileSync(existing, 'utf8')).toBe('keep me');

    const hard = join(dir, 'hard.db');
    linkSync(original, hard);
    expect(failureCodeOf(() => exportOnce(original, hard))).toBe('refused');

    expect(failureCodeOf(() => exportOnce(original, original))).toBe('refused');
    expect(sha256Of(original)).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('reads the same database through another name or a link, and refuses a link to it as the output', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const alias = join(dir, 'alias-name.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    const before = sha256Of(original);
    symlinkSync(original, alias);

    const report = exportOnce(alias, out, null);
    expect(report.sourceSha256).toBe(digestOf(original));
    expect(readReverieDb(out).facts).toHaveLength(2);
    expect(sha256Of(original)).toBe(before);

    // The link names the original, so it is refused even though it points to the same file.
    expect(failureCodeOf(() => exportOnce(original, alias))).toBe('refused');
    expect(sha256Of(original)).toBe(before);
  });

  it('reads the same database through a hard link under another name', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const other = join(dir, 'other-name.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    const before = sha256Of(original);
    linkSync(original, other);

    exportOnce(other, out);
    expect(readReverieDb(out).facts).toHaveLength(2);
    expect(failureCodeOf(() => exportOnce(original, other))).toBe('refused');
    expect(sha256Of(original)).toBe(before);
  });

  it('publishes nothing when the export is interrupted, and the original is unchanged', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    const before = sha256Of(original);

    expect(() => exportReverieCopy({
      projectRoot: project,
      dbPath: original,
      outPath: out,
      since: null,
      beforePublish: () => {
        throw new Error('interrupted before publish');
      },
    })).toThrow('interrupted before publish');
    expect(existsSync(out)).toBe(false);
    expect(sha256Of(original)).toBe(before);
  });

  it('publishes nothing when the original changes during the export', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);

    expect(failureCodeOf(() => exportReverieCopy({
      projectRoot: project,
      dbPath: original,
      outPath: out,
      since: null,
      beforePublish: () => appendFileSync(original, 'changed during export'),
    }))).toBe('changed');
    expect(existsSync(out)).toBe(false);
  });

  it('refuses the export when a registered project cannot be read, and writes nothing', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);

    const projectDir = scratchDir('omc-reverie-export-unreadable-');
    execFileSync('git', ['init', '-q'], { cwd: projectDir, windowsHide: true });
    const cwd = process.cwd();
    process.chdir(projectDir);
    clearWorktreeCache();
    try {
      registerProject(projectDir);
    } finally {
      process.chdir(cwd);
      clearWorktreeCache();
    }
    const wiki = getWikiDir(projectDir);
    mkdirSync(wiki, { recursive: true });
    writeFileSync(join(wiki, 'broken.md'), 'no frontmatter here, so the page cannot be read');

    expect(failureCodeOf(() => exportOnce(original, out))).toBe('unreadable');
    expect(existsSync(out)).toBe(false);
  });

  it('keeps the row of a deleted page when the row changed in the reverie database', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);
    withOriginal(original, "UPDATE facts SET content = 'Alpha edited in reverie' WHERE id = 'a1'");
    rmSync(join(libraryDir(), pageOf('a1').filename));

    const report = exportOnce(original, out);

    expect(report.removed).toBe(0);
    expect(report.skipped.some((item) => item.startsWith('fact a1:'))).toBe(true);
    expect(readReverieDb(out).facts.find((row) => row.id === 'a1')?.content).toBe('Alpha edited in reverie');
  });

  it('refuses the export when the library folder is gone and the journal has entries', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    await importOnce(original);
    rmSync(libraryDir(), { recursive: true, force: true });

    expect(failureCodeOf(() => exportOnce(original, out))).toBe('refused');
    expect(existsSync(out)).toBe(false);
  });

  it('keeps an OMC row that the reverie database changed after the copy was accepted', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    writePage(globalWikiOf(project), omcPage('omc-fact.md', 'Omc fact', 'Omc fact text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    const id = rowIdOf(original, 'Omc fact text');
    withOriginal(original, `UPDATE facts SET content = 'Edited in reverie' WHERE id = '${id}'`);

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ created: 0, updated: 0 });
    expect(report.skipped.some((item) => item.startsWith('omc-fact.md:'))).toBe(true);
    expect(readReverieDb(second).facts.find((row) => row.id === id)?.content).toBe('Edited in reverie');
  });

  it('does not put back an OMC row that the reverie database deleted after the copy was accepted', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    writePage(globalWikiOf(project), omcPage('omc-fact.md', 'Omc fact', 'Omc fact text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    const id = rowIdOf(original, 'Omc fact text');
    withOriginal(original, `DELETE FROM facts WHERE id = '${id}'`);

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ created: 0, updated: 0 });
    expect(report.skipped.some((item) => item.startsWith('omc-fact.md:'))).toBe(true);
    expect(readReverieDb(second).facts.some((row) => row.id === id)).toBe(false);
  });

  it('keeps an OMC row that the reverie database replaced under the same id', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    writePage(globalWikiOf(project), omcPage('omc-fact.md', 'Omc fact', 'Omc fact text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    const id = rowIdOf(original, 'Omc fact text');
    withOriginal(original, `DELETE FROM facts WHERE id = '${id}';
      INSERT INTO facts (id, content, content_hash, valid_from, created_at, tags) VALUES ('${id}', 'Replaced in reverie', 'hash-replaced', '${A1_SQL}', '${A1_SQL}', '[]');`);

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ created: 0, updated: 0 });
    expect(report.skipped.some((item) => item.startsWith('omc-fact.md:'))).toBe(true);
    expect(readReverieDb(second).facts.find((row) => row.id === id)?.content).toBe('Replaced in reverie');
  });

  it('writes a later OMC change to an OMC row that the reverie database has not changed', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    writePage(globalWikiOf(project), omcPage('omc-fact.md', 'Omc fact', 'Omc fact text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    const id = rowIdOf(original, 'Omc fact text');
    writePage(globalWikiOf(project), omcPage('omc-fact.md', 'Omc fact', 'Omc fact text changed'));

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ created: 0, updated: 1, skipped: [] });
    expect(readReverieDb(second).facts.find((row) => row.id === id)?.content).toBe('Omc fact text changed');
  });

  it('writes a second OMC edit of an imported page after the copy was accepted', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    await importOnce(original);
    editPage(pageOf('a1'), 'Alpha changed text');
    exportOnce(original, first);
    copyFileSync(first, original);
    editPage(pageOf('a1'), 'Alpha second text');

    const report = exportOnce(original, second);

    expect(report.skipped).toEqual([]);
    expect(readReverieDb(second).facts.find((row) => row.id === 'a1')?.content).toBe('Alpha second text');
  });

  it('takes back an exported edit when the page returns to the import text', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    await importOnce(original);
    const imported = pageOf('a1').content;
    editPage(pageOf('a1'), 'Alpha changed text');
    exportOnce(original, first);
    copyFileSync(first, original);
    editPage(pageOf('a1'), imported);

    const report = exportOnce(original, second);

    expect(report.skipped).toEqual([]);
    expect(readReverieDb(second).facts.find((row) => row.id === 'a1')?.content).toBe('Alpha fact text');
  });

  it('removes the row of an imported page deleted after an exported edit, once the copy was accepted', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    await importOnce(original);
    editPage(pageOf('a1'), 'Alpha changed text');
    exportOnce(original, first);
    copyFileSync(first, original);
    rmSync(join(libraryDir(), pageOf('a1').filename));

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ removed: 1, skipped: [] });
    expect(readReverieDb(second).facts.map((row) => row.id)).toEqual(['a2']);
  });

  it('keeps a private block of the reverie row that the page does not have', async () => {
    process.env.OMC_PRIVATE_TAGS = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    withOriginal(original, "UPDATE facts SET content = 'Alpha <private>secret</private> fact text' WHERE id = 'a1'");
    await importOnce(original);
    const page = pageOf('a1');
    expect(page.content).not.toContain('secret');
    editPage(page, 'Alpha edited in OMC');

    const report = exportOnce(original, out);

    expect(report.updated).toBe(0);
    expect(report.skipped.some((item) => item.startsWith(`${page.filename}:`))).toBe(true);
    expect(readReverieDb(out).facts.find((row) => row.id === 'a1')?.content).toBe('Alpha <private>secret</private> fact text');
  });

  it('imports an accepted copy again without a second page or a conflict, when the library still holds the OMC page', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    createOriginal(original);
    await importOnce(original);
    writePage(globalWikiOf(project), omcPage('gamma-omc-note.md', 'Gamma omc note', 'Gamma text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    const before = libraryFilenames();

    const report = await importOnce(original);

    expect(report).toMatchObject({ written: 0, items: [] });
    expect(libraryFilenames()).toEqual(before);
  });

  it('imports the copy of an OMC page as a new page when the library does not hold that page', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    createOriginal(original);
    writePage(globalWikiOf(project), omcPage('gamma-omc-note.md', 'Gamma omc note', 'Gamma text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    const id = rowIdOf(original, 'Gamma text');
    rmSync(join(libraryDir(), 'gamma-omc-note.md'));

    const report = await importOnce(original);

    expect(report.items.filter((item) => item.action !== 'create')).toEqual([]);
    expect(report.items).toContainEqual({ id, action: 'create', reason: 'new entry' });
    expect(pageOf(id).frontmatter.imported_from?.id).toBe(id);
  });

  it('reports a copy of an OMC page that changed in the reverie database as a conflict, and imports nothing', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    createOriginal(original);
    await importOnce(original);
    writePage(globalWikiOf(project), omcPage('gamma-omc-note.md', 'Gamma omc note', 'Gamma text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    const id = rowIdOf(original, 'Gamma text');
    withOriginal(original, `UPDATE facts SET content = 'Gamma edited in reverie' WHERE id = '${id}'`);
    const before = libraryFilenames();

    const report = await importOnce(original);

    expect(report.items).toEqual([{ id, action: 'conflict', reason: expect.stringContaining('changed in the reverie database') }]);
    expect(report.written).toBe(0);
    expect(libraryFilenames()).toEqual(before);
    expect(readAllPages(globalWikiOf(project)).find((page) => page.filename === 'gamma-omc-note.md')?.content.trim()).toBe('Gamma text');
    expect(readReverieDb(original).facts.find((row) => row.id === id)?.content).toBe('Gamma edited in reverie');
  });

  it('does not report a conflict for an imported page changed in OMC after its exported row was accepted', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    createOriginal(original);
    await importOnce(original);
    editPage(pageOf('a1'), 'Alpha changed text');
    exportOnce(original, first);
    copyFileSync(first, original);

    const report = await importOnce(original);

    expect(report.items).toEqual([{ id: 'a1', action: 'changed-by-hand', reason: 'the page was changed by hand; kept as it is' }]);
    expect(report.written).toBe(0);
    expect(pageOf('a1').content.trim()).toBe('Alpha changed text');
  });

  it('names the wiki claims of a registered project in the report, since the copy does not carry them', async () => {
    process.env.OMC_WIKI_CLAIMS = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    const projectDir = scratchDir('omc-reverie-export-claims-');
    execFileSync('git', ['init', '-q'], { cwd: projectDir, windowsHide: true });
    mkdirSync(join(projectDir, 'docs'));
    writeFileSync(join(projectDir, 'docs', 'a.md'), 'one\ntwo\nthree\n');
    writePage(projectDir, omcPage('subject.md', 'Subject', 'Subject body'));
    const cwd = process.cwd();
    process.chdir(projectDir);
    clearWorktreeCache();
    try {
      registerProject(projectDir);
    } finally {
      process.chdir(cwd);
      clearWorktreeCache();
    }
    const evidence = attachEvidence(projectDir, { kind: 'file', path: 'docs/a.md', lines: { from: 1, to: 1 }, quote: 'one', privacyTier: 'internal' }).id;
    for (const [index, text] of ['First claim.', 'Second claim.'].entries()) {
      runClaimWrite(projectDir, {
        action: 'add',
        requestId: `export-claim-${index + 1}`,
        subject: 'subject.md',
        text,
        claimKind: 'fact',
        assertionOrigin: 'source',
        evidence: [evidence],
      });
    }

    const report = exportOnce(original, out);

    expect(report.skipped.filter((item) => item.includes('wiki claims'))).toEqual([expect.stringMatching(/: 2 wiki claims are not in the copy; /)]);
  });

  it('keeps a replacement that the copy holds when the page changed its text and the copy was accepted', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    withOriginal(original, EXCLUDED_SUCCESSOR_SQL);
    await importOnce(original, ['indeks']);
    editPage(pageOf('a1'), 'Alpha changed text');
    exportOnce(original, first);
    copyFileSync(first, original);

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ created: 0, updated: 0, withdrawn: 0, removed: 0, skipped: [] });
    expect(readReverieDb(second).facts.find((row) => row.id === 'a1')?.supersededBy).toBe('a3');
  });

  it('keeps the private block and the replacement of a row through an export after the copy was accepted', async () => {
    process.env.OMC_PRIVATE_TAGS = '1';
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    withOriginal(original, "UPDATE facts SET content = 'Alpha <private>secret</private> fact text' WHERE id = 'a1'");
    await importOnce(original);
    const page = pageOf('a1');
    writePage(globalWikiOf(project), omcPage('zzz-replacement.md', 'Replacement', 'Replacement text'));
    writePage(globalWikiOf(project), {
      ...page,
      frontmatter: { ...page.frontmatter, lifecycle: 'superseded', superseded_by: 'zzz-replacement.md', lifecycle_at: '2027-01-02T00:00:00.000Z' },
    });
    exportOnce(original, first);
    copyFileSync(first, original);

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ created: 0, updated: 0, skipped: [] });
    const row = readReverieDb(second).facts.find((fact) => fact.id === 'a1');
    expect(row?.content).toBe('Alpha <private>secret</private> fact text');
    expect(row?.supersededBy).toBe(rowIdOf(second, 'Replacement text'));
  });

  it('keeps the private block of an episode outcome when the page changes another part of the episode', async () => {
    process.env.OMC_PRIVATE_TAGS = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    withOriginal(
      original,
      `INSERT INTO episodes (id, situation, action, outcome, preemptive, content_hash, created_at, tags)
       VALUES ('e1', 'Situation text', 'Action text', '<private>haslo</private>', NULL, 'hash-e1', '${A1_SQL}', '[]');`,
    );
    await importOnce(original);
    const page = pageOf('e1');
    editPage(page, '## Situation\n\nSituation text\n\n## Action\n\nAction changed in OMC');

    const report = exportOnce(original, out);

    expect(report.updated).toBe(0);
    expect(report.skipped.some((item) => item.startsWith(`${page.filename}:`))).toBe(true);
    expect(readReverieDb(out).episodes.find((row) => row.id === 'e1')?.outcome).toBe('<private>haslo</private>');
  });

  it('hashes the episode row as it holds the text after a change of one of its parts', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const out = join(dir, 'copy.db');
    createOriginal(original);
    withOriginal(
      original,
      `INSERT INTO episodes (id, situation, action, outcome, preemptive, content_hash, created_at, tags)
       VALUES ('e1', 'Situation text', 'Action text', 'Outcome text', NULL, 'hash-e1', '${A1_SQL}', '[]');`,
    );
    await importOnce(original);
    editPage(pageOf('e1'), '## Situation\n\nSituation text\n\n## Action\n\nAction changed in OMC\n\n## Outcome\n\nOutcome text');

    const report = exportOnce(original, out);
    const row = readReverieDb(out).episodes.find((episode) => episode.id === 'e1');

    expect(report).toMatchObject({ updated: 1, skipped: [] });
    expect(row?.action).toBe('Action changed in OMC');
    expect(row?.contentHash).toBe(
      createHash('sha256').update(JSON.stringify([row?.situation, row?.action, row?.outcome, row?.preemptive])).digest('hex'),
    );
  });

  it('writes an imported page again when the user restores it after the copy withdrew its row', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    await importOnce(original);
    const a2 = pageOf('a2');
    writePage(globalWikiOf(project), {
      ...a2,
      frontmatter: { ...a2.frontmatter, lifecycle: 'withdrawn', lifecycle_at: '2027-01-02T00:00:00.000Z', lifecycle_reason: 'test' },
    });
    exportOnce(original, first);
    copyFileSync(first, original);
    expect(readReverieDb(original).facts.map((row) => row.id)).toEqual(['a1']);
    writePage(globalWikiOf(project), a2);

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ created: 1, skipped: [expect.stringContaining(`${a2.filename}: the row is written again`)] });
    expect(report.skipped[0]).toContain('any private block the import removed');
    expect(readReverieDb(second).facts.find((row) => row.id === 'a2')?.content).toBe('Beta fact text');
  });

  it('keeps the source and confidence of an accepted OMC row when the page did not change', () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    createOriginal(original);
    writePage(globalWikiOf(project), omcPage('omc-fact.md', 'Omc fact', 'Omc fact text'));
    exportOnce(original, first);
    copyFileSync(first, original);

    const report = exportOnce(original, second);

    expect(report).toMatchObject({ created: 0, updated: 0, skipped: [] });
    const row = readReverieDb(second).facts.find((fact) => fact.content === 'Omc fact text');
    expect(row?.source).toBe('inferred');
    expect(row?.confidence).toBe(1);
  });

  it('changes no row in two exports in a row, when OMC changed nothing after the first copy was accepted', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    const second = join(dir, 'second.db');
    const third = join(dir, 'third.db');
    createOriginal(original);
    await importOnce(original);
    editPage(pageOf('a1'), 'Alpha changed text');
    writePage(globalWikiOf(project), omcPage('omc-fact.md', 'Omc fact', 'Omc fact text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    const accepted = exportOnce(original, second);
    copyFileSync(second, original);
    const again = exportOnce(original, third);

    for (const report of [accepted, again]) {
      expect(report).toMatchObject({ created: 0, updated: 0, withdrawn: 0, removed: 0, vectorsMarked: 0, skipped: [] });
    }
  });

  it('does not make a library page of a page of a registered project once its copy was accepted', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    createOriginal(original);
    await importOnce(original);
    const projectDir = scratchDir('omc-reverie-export-registered-');
    execFileSync('git', ['init', '-q'], { cwd: projectDir, windowsHide: true });
    writePage(projectDir, omcPage('notes.md', 'Notes', 'Notes text'));
    const cwd = process.cwd();
    process.chdir(projectDir);
    clearWorktreeCache();
    try {
      registerProject(projectDir);
    } finally {
      process.chdir(cwd);
      clearWorktreeCache();
    }
    exportOnce(original, first);
    copyFileSync(first, original);
    const before = libraryFilenames();

    const report = await importOnce(original);

    expect(report).toMatchObject({ written: 0, items: [] });
    expect(libraryFilenames()).toEqual(before);
  });

  it('reports a copy whose links changed in reverie as a conflict when the page was edited in OMC', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    createOriginal(original);
    await importOnce(original);
    editPage(pageOf('a1'), 'Alpha changed text');
    exportOnce(original, first);
    copyFileSync(first, original);
    withOriginal(original, "INSERT INTO memory_edges (src_id, dst_id, edge_type, weight, created_at) VALUES ('a1', 'a2', 'related', 1, '2027-01-02 00:00:00')");

    const report = await importOnce(original);

    expect(report.items).toEqual([{ id: 'a1', action: 'conflict', reason: expect.stringContaining('source changed') }]);
    expect(report.written).toBe(0);
  });

  it('reports a copy of an OMC row whose text the library page does not hold as a conflict, and writes nothing', async () => {
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    createOriginal(original);
    await importOnce(original);
    editPage(pageOf('a1'), 'Alpha changed text');
    exportOnce(original, first);
    copyFileSync(first, original);
    editPage(pageOf('a1'), 'Alpha fact text');
    const before = libraryFilenames();

    const report = await importOnce(original);

    expect(report.items).toEqual([{ id: 'a1', action: 'conflict', reason: expect.stringContaining('neither is changed') }]);
    expect(report.written).toBe(0);
    expect(libraryFilenames()).toEqual(before);
    expect(pageOf('a1').content.trim()).toBe('Alpha fact text');
  });

  it('replaces an imported page by the copy of an OMC page of the library, with no blocked replacement', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const dir = scratchDir();
    const original = join(dir, 'reverie.db');
    const first = join(dir, 'first.db');
    createOriginal(original);
    writePage(globalWikiOf(project), omcPage('zzz-replacement.md', 'Replacement', 'Replacement text'));
    exportOnce(original, first);
    copyFileSync(first, original);
    withOriginal(original, `UPDATE facts SET superseded_by = '${rowIdOf(original, 'Replacement text')}' WHERE id = 'a1'`);

    const report = await importOnce(original);

    expect(report.replacements.blocked).toEqual([]);
    expect(pageOf('a1').frontmatter.lifecycle).toBe('superseded');
    expect(pageOf('a1').frontmatter.superseded_by).toBe('zzz-replacement.md');
  });
});
