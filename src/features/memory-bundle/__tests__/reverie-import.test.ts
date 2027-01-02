/**
 * Import of a reverie database into the global library: the preview writes nothing, a repeat run writes nothing, a page changed by hand is
 * never overwritten, a name held by another page is left alone, a page is found by its reverie id after a rename, an interrupted run
 * resumes to the same pages, off-record refuses the write, an accessed_at change only touches the journal, an entry that left the database
 * is withdrawn only through the journal, replacements are applied once, excluded tags are left out, --verify reports what differs.
 * The state of a page follows the database, the page and the state the import last set: a state the user set is kept, and an interrupted
 * state change resumes under its request id from the journal.
 * The reader is replaced by a snapshot built here, so no database file is opened.
 */
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { getWikiDir, listPages, readAllPages, readPage, writePage, writePageUnsafe } from '../../../hooks/wiki/storage.js';
import { RECEIPTS_DIR, readReceipt, runWikiLifecycle, type WikiLifecycleInput } from '../../../hooks/wiki/lifecycle.js';
import { linkPage } from '../../../hooks/wiki/relations.js';
import { globalIndexPath, searchGlobalLibrary } from '../../../hooks/wiki/memory-index.js';
import { servablePage } from '../../../hooks/memory-recall/candidates.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../../../hooks/wiki/types.js';
import {
  approvalStorePath,
  approveGlobalEntries,
  approvedHashesUnder,
  GLOBAL_STORAGE_KEY,
  isGlobalApproved,
  moveGlobalApprovals,
  revokeGlobalApproval,
} from '../../memory/approvals.js';
import { globalWikiOf } from '../../memory/global.js';
import {
  type ReverieEntity,
  type ReverieEpisode,
  type ReverieFact,
  type ReverieSnapshot,
  type ReverieSupersession,
  rowKey,
  stableKey,
} from '../reverie-db.js';
import {
  changedByHand,
  importReverieDb,
  type ReverieImportOptions,
  type ReverieImportReport,
  ownRowId,
  reverieJournalFile,
} from '../reverie-import.js';
import { mapReverieSnapshot } from '../reverie-map.js';

/** Runs before each write of the library approvals, so a test can change an approval between the read that chose it and the write. */
let beforeLibraryApprovalsWrite: (() => void) | null = null;

vi.mock('../../memory/approvals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../memory/approvals.js')>();
  return {
    ...actual,
    approveGlobalEntries: (entries: Parameters<typeof actual.approveGlobalEntries>[0]) => {
      beforeLibraryApprovalsWrite?.();
      return actual.approveGlobalEntries(entries);
    },
    moveGlobalApprovals: (moves: Parameters<typeof actual.moveGlobalApprovals>[0]) => {
      beforeLibraryApprovalsWrite?.();
      return actual.moveGlobalApprovals(moves);
    },
  };
});

type Restate = Extract<WikiLifecycleInput, { action: 'restate' }>;

/** The import journal as the file holds it. */
interface JournalFile {
  databases: Record<string, Record<string, { key: string }>>;
  states: Record<string, { kind: string; by?: string }>;
  pending: { key: string; request: Restate } | null;
}

const CREATED_A1 = '2026-01-02T03:04:05.000Z';
const CREATED_A2 = '2026-01-03T03:04:05.000Z';
const OLD1_CREATED = '2026-01-01T00:00:00.000Z';
const NEW1_CREATED = '2026-02-01T00:00:00.000Z';
const B1_CREATED = '2026-01-05T00:00:00.000Z';
const C1_CREATED = '2026-02-05T00:00:00.000Z';
const D1_CREATED = '2026-01-06T00:00:00.000Z';
const X1_CREATED = '2026-02-02T00:00:00.000Z';
const Y1_CREATED = '2026-02-10T00:00:00.000Z';
const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE', 'OMC_MEMORY', 'OMC_MEMORY_GUARD', 'OMC_WIKI_HISTORY', 'OMC_PRIVATE_TAGS', 'OMC_EMBED_URL'] as const;
const DB = 'fake-reverie.db';
const OLDER_DB = 'older-copy.db';

let home: string;
let project: string;
let saved: Record<string, string | undefined>;
const scratch: string[] = [];

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-reverie-home-')));
  project = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-reverie-project-')));
  process.env.OMC_HOME = home;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.OMC_MEMORY;
  delete process.env.OMC_MEMORY_GUARD;
  delete process.env.OMC_WIKI_HISTORY;
  delete process.env.OMC_PRIVATE_TAGS;
  delete process.env.OMC_EMBED_URL;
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

function scratchDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

function fact(id: string, content: string, createdAt: string, extra: Partial<ReverieFact> = {}): ReverieFact {
  return {
    id,
    key: stableKey('fact', id, createdAt),
    content,
    contentHash: `hash-${id}`,
    subtype: 'project',
    source: 'test',
    confidence: 0.9,
    validFrom: createdAt,
    createdAt,
    accessedAt: null,
    supersededBy: null,
    tags: [],
    ...extra,
  };
}

function snapshot(
  facts: ReverieFact[],
  supersessions: ReverieSupersession[] = [],
  cycles: string[][] = [],
): ReverieSnapshot {
  return {
    schemaVersion: 5,
    facts,
    episodes: [],
    entities: [],
    mentions: [],
    edges: [],
    legacyLinks: [],
    supersessions,
    chains: { broken: [], cycles },
    omitted: { vectors: 0, groups: 0, counters: 0, clock: 0, sessions: 0 },
    skipped: [],
    notes: [],
    absent: [],
    deletedEntries: 'not-recorded',
  };
}

const a1 = (): ReverieFact => fact('a1', 'Alpha fact text', CREATED_A1);
const a2 = (): ReverieFact => fact('a2', 'Beta fact text', CREATED_A2);
/** Fact a1, which names `supersededBy` as the fact that replaces it (null when none). */
const a1To = (supersededBy: string | null = null): ReverieFact => fact('a1', 'Alpha fact text', CREATED_A1, { supersededBy });
const b1 = (supersededBy: string | null = null): ReverieFact => fact('b1', 'Beta rule text', B1_CREATED, { supersededBy });
const c1 = (): ReverieFact => fact('c1', 'Gamma rule text', C1_CREATED);
const d1 = (supersededBy: string | null = null): ReverieFact => fact('d1', 'Delta rule text', D1_CREATED, { supersededBy });
const x1 = (content = 'Target rule text', extra: Partial<ReverieFact> = {}): ReverieFact => fact('x1', content, X1_CREATED, extra);
const y1 = (): ReverieFact => fact('y1', 'Other rule text', Y1_CREATED);
const old1 = (supersededBy: string | null = null): ReverieFact => fact('old1', 'Old rule text', OLD1_CREATED, { supersededBy });
const new1 = (): ReverieFact => fact('new1', 'New rule text', NEW1_CREATED);

function run(source: ReverieSnapshot, extra: Partial<ReverieImportOptions> = {}): Promise<ReverieImportReport> {
  return importReverieDb({
    projectRoot: project,
    dbPath: join(project, DB),
    apply: false,
    verify: false,
    read: () => source,
    refusal: () => null,
    ...extra,
  });
}

function libraryRoot() {
  return globalWikiOf(project);
}

function pageById(id: string): WikiPage {
  const found = readAllPages(libraryRoot()).find((page) => page.frontmatter.imported_from?.id === id);
  if (found === undefined) throw new Error(`no page imported from ${id}`);
  return found;
}

function mappedName(source: ReverieSnapshot, id: string): string {
  const found = mapReverieSnapshot(source).pages.find((page) => page.frontmatter.imported_from?.id === id);
  if (found === undefined) throw new Error(`the mapping gives no page for ${id}`);
  return found.filename;
}

function lifecycleOf(id: string): string | undefined {
  return pageById(id).frontmatter.lifecycle;
}

function supersededByOf(id: string): string | undefined {
  return pageById(id).frontmatter.superseded_by;
}

function supersedesOf(id: string): string[] {
  return [...(pageById(id).frontmatter.supersedes ?? [])].sort();
}

function bytesOfLibrary(): Record<string, string> {
  const dir = getWikiDir(libraryRoot());
  return Object.fromEntries(listPages(libraryRoot()).map((name) => [name, readFileSync(join(dir, name), 'utf8')]));
}

/** The bytes a repeat run must leave unchanged: the pages, index.md, log.md, the receipts and the journal. */
function diskBytes(): Record<string, string> {
  const wiki = getWikiDir(libraryRoot());
  const files: Record<string, string> = { ...bytesOfLibrary() };
  for (const name of ['index.md', 'log.md']) {
    files[name] = existsSync(join(wiki, name)) ? readFileSync(join(wiki, name), 'utf8') : '';
  }
  const receipts = join(wiki, RECEIPTS_DIR);
  for (const name of existsSync(receipts) ? readdirSync(receipts) : []) {
    files[`${RECEIPTS_DIR}/${name}`] = readFileSync(join(receipts, name), 'utf8');
  }
  files.journal = readFileSync(reverieJournalFile(), 'utf8');
  return files;
}

/** A second identical run writes nothing: no page, index, log, receipt or journal byte changes. */
async function expectRepeatChangesNothing(source: ReverieSnapshot, extra: Partial<ReverieImportOptions> = {}): Promise<void> {
  const before = diskBytes();
  const again = await run(source, { apply: true, ...extra });
  expect(again.written).toBe(0);
  expect(diskBytes()).toEqual(before);
}

function actionOf(report: ReverieImportReport, id: string): string | undefined {
  return report.items.find((item) => item.id === id)?.action;
}

/** The ids of the receipts of this library whose request id starts with `prefix`. */
function receiptIds(prefix: string): string[] {
  const dir = join(getWikiDir(libraryRoot()), RECEIPTS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.json'))
    .map((name) => basename(name, '.json'));
}

function journalOf(): JournalFile {
  return JSON.parse(readFileSync(reverieJournalFile(), 'utf8')) as JournalFile;
}

function journalKeysOfDb(): string[] {
  return Object.keys(journalOf().databases[resolve(join(project, DB))] ?? {}).sort();
}

/** Writes a pending state change into the journal, as an interrupted run leaves it. */
function writePending(key: string, request: Restate): void {
  const journal = { ...journalOf(), pending: { key, request } };
  writeFileSync(reverieJournalFile(), `${JSON.stringify(journal, null, 2)}\n`);
}

/** Copies the files back from a copy of the home directory, keeping their place under the home. */
function restoreFrom(backup: string, files: string[]): void {
  for (const file of files) copyFileSync(join(backup, relative(home, file)), file);
}

function userPage(filename: string, title: string, content: string): WikiPage {
  return {
    filename,
    content,
    frontmatter: {
      title,
      tags: [],
      created: '2026-03-01T00:00:00.000Z',
      updated: '2026-03-01T00:00:00.000Z',
      sources: [],
      links: [],
      category: 'reference',
      confidence: 'high',
      schemaVersion: WIKI_SCHEMA_VERSION,
    },
  };
}

/**
 * Imports the two pages of a replacement, copies the home, and then imports the replacement of the first page by the second. Returns the
 * copy of the home taken before the replacement and the request the replacement's receipt holds.
 */
async function replacementInterrupted(): Promise<{ backup: string; request: Restate; replacing: ReverieSnapshot }> {
  process.env.OMC_WIKI_HISTORY = '1';
  await run(snapshot([old1(), new1()]), { apply: true });
  const backup = join(scratchDir('omc-reverie-backup-'), 'home');
  cpSync(home, backup, { recursive: true });
  const replacing = snapshot([old1(), new1()], [{ from: 'old1', to: 'new1' }]);
  await run(replacing, { apply: true });
  const [id] = receiptIds('reverie-');
  const receipt = id === undefined ? null : readReceipt(libraryRoot(), id);
  if (receipt === null) throw new Error('the replacement left no receipt');
  return { backup, request: receipt.request as Restate, replacing };
}

describe('omc memory import --from reverie', () => {
  it('the preview lists the pages and writes nothing', async () => {
    const report = await run(snapshot([a1(), a2()]));

    expect(report.applied).toBe(false);
    expect(report.written).toBe(0);
    expect(report.items.map((item) => item.action)).toEqual(['create', 'create']);
    expect(listPages(libraryRoot())).toEqual([]);
  });

  it('a repeat apply writes nothing and keeps the same files', async () => {
    const source = snapshot([a1(), a2()]);
    const first = await run(source, { apply: true });
    const written = bytesOfLibrary();
    const second = await run(source, { apply: true, verify: true });

    expect(first.written).toBe(2);
    expect(second.written).toBe(0);
    expect(second.applied).toBe(true);
    expect(second.items).toEqual([]);
    expect(second.verifyDiffs).toEqual([]);
    expect(bytesOfLibrary()).toEqual(written);
  });

  it('a page changed by hand is never overwritten, and a changed source leaves it to the owner', async () => {
    await run(snapshot([a1(), a2()]), { apply: true });
    const file = mappedName(snapshot([a1()]), 'a1');
    const path = join(getWikiDir(libraryRoot()), file);
    writeFileSync(path, readFileSync(path, 'utf8').replace('Alpha fact text', 'Hand edited text'));

    const changedSource = await run(snapshot([fact('a1', 'Alpha fact, new source', CREATED_A1), a2()]), { apply: true });
    expect(actionOf(changedSource, 'a1')).toBe('conflict');
    expect(readFileSync(path, 'utf8')).toContain('Hand edited text');

    const sameSource = await run(snapshot([a1(), a2()]), { apply: true });
    expect(actionOf(sameSource, 'a1')).toBe('changed-by-hand');
    expect(readFileSync(path, 'utf8')).toContain('Hand edited text');
  });

  it('a name held by a page of the user is left alone, and other names do not change', async () => {
    const source = snapshot([a1(), a2()]);
    const taken = mappedName(source, 'a1');
    await writePage(libraryRoot(), userPage(taken, 'Mine', 'My own text'));

    const report = await run(source, { apply: true });

    expect(actionOf(report, 'a1')).toBe('name-taken');
    expect(actionOf(report, 'a2')).toBe('create');
    expect(readAllPages(libraryRoot()).find((page) => page.filename === taken)?.content).toBe('My own text');
    expect(pageById('a2').filename).toBe(mappedName(source, 'a2'));
  });

  it('an imported page is recognised by its reverie id after a rename', async () => {
    const source = snapshot([a1(), a2()]);
    await run(source, { apply: true });
    const dir = getWikiDir(libraryRoot());
    renameSync(join(dir, mappedName(source, 'a1')), join(dir, 'moved-by-hand.md'));

    const report = await run(source, { apply: true });

    expect(report.written).toBe(0);
    expect(report.items).toEqual([]);
    expect(listPages(libraryRoot()).sort()).toEqual(['moved-by-hand.md', mappedName(source, 'a2')].sort());
  });

  it('an interrupted run resumes to the same pages as one run', async () => {
    const source = snapshot([a1(), a2()]);
    await expect(run(source, {
      apply: true,
      batchItems: 1,
      afterBatch: (batch) => {
        if (batch === 1) throw new Error('interrupted');
      },
    })).rejects.toThrow('interrupted');
    expect(listPages(libraryRoot())).toHaveLength(1);

    const resumed = await run(source, { apply: true });
    const again = await run(source, { apply: true });

    expect(resumed.written).toBe(1);
    expect(again.written).toBe(0);
    const expected = mapReverieSnapshot(source).pages;
    for (const page of expected) {
      const stored = pageById(page.frontmatter.imported_from?.id ?? '');
      expect(stored.content).toBe(page.content);
      expect(stored.frontmatter.imported_from?.page_digest).toBe(page.frontmatter.imported_from?.page_digest);
    }
  });

  it('an off-record session refuses the apply before anything is written', async () => {
    await expect(run(snapshot([a1()]), { apply: true, refusal: () => 'Memory write refused: this session is off-record.' }))
      .rejects.toThrow('off-record');
    expect(listPages(libraryRoot())).toEqual([]);
  });

  it('a change of accessed_at only changes the journal', async () => {
    const source = snapshot([a1()]);
    await run(source, { apply: true });
    const before = bytesOfLibrary();
    const touched = snapshot([fact('a1', 'Alpha fact text', CREATED_A1, { accessedAt: '2026-05-01T00:00:00.000Z' })]);

    const report = await run(touched, { apply: true, verify: true });

    expect(report.written).toBe(0);
    expect(report.journalOnly).toBe(1);
    expect(bytesOfLibrary()).toEqual(before);
    expect(report.verifyDiffs).toEqual([]);
  });

  it('an entry that left the database is withdrawn only through the journal, and an empty database withdraws nothing', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });

    const other = await run(snapshot([a1()]), { apply: true, dbPath: join(project, 'other.db') });
    expect(actionOf(other, 'a2')).toBeUndefined();
    expect(pageById('a2').frontmatter.lifecycle).toBeUndefined();

    const withdrawn = await run(snapshot([a1()]), { apply: true });
    expect(actionOf(withdrawn, 'a2')).toBe('withdraw');
    expect(pageById('a2').frontmatter.lifecycle).toBe('withdrawn');
    expect(pageById('a1').frontmatter.lifecycle).toBeUndefined();

    const empty = await run(snapshot([]), { apply: true });
    expect(empty.items).toEqual([]);
    expect(pageById('a1').frontmatter.lifecycle).toBeUndefined();
  });

  it('a replacement is applied once and a repeat run leaves the pages as they are', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const source = snapshot([old1('new1'), new1()], [{ from: 'old1', to: 'new1' }]);

    const first = await run(source, { apply: true });
    const second = await run(source, { apply: true, verify: true });

    expect(first.replacements.applied).toBe(1);
    expect(pageById('old1').frontmatter.lifecycle).toBe('superseded');
    expect(pageById('old1').frontmatter.superseded_by).toBe(mappedName(source, 'new1'));
    expect(second.replacements.applied).toBe(0);
    expect(second.replacements.alreadyDone).toBe(1);
    expect(second.written).toBe(0);
    expect(second.verifyDiffs).toEqual([]);
  });

  it('an excluded tag leaves the entry out', async () => {
    const source = snapshot([a1(), fact('a3', 'Gamma index text', '2026-01-04T00:00:00.000Z', { tags: ['indeks'] })]);

    await run(source, { apply: true, excludeTags: ['indeks'] });

    expect(readAllPages(libraryRoot()).map((page) => page.frontmatter.imported_from?.id).sort()).toEqual(['a1']);
  });

  it('--verify reports the difference a hand edit leaves', async () => {
    const source = snapshot([a1()]);
    await run(source, { apply: true });
    const path = join(getWikiDir(libraryRoot()), mappedName(source, 'a1'));
    writeFileSync(path, readFileSync(path, 'utf8').replace('Alpha fact text', 'Hand edited text'));

    const report = await run(source, { verify: true });

    expect(report.verifyDiffs).toEqual([expect.stringContaining('a1: changed-by-hand')]);
  });

  it('a text that the library or the project blacklist names is refused and listed as a failure', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    addBlacklistEntry(libraryRoot(), { pattern: 'forbidden library phrase', kind: 'substring', reason: 'test' });
    addBlacklistEntry(project, { pattern: 'projecttagword', kind: 'substring', reason: 'test' });
    const source = snapshot([
      fact('a1', 'Text with a Forbidden Library Phrase inside', CREATED_A1),
      fact('a2', 'Plain text', CREATED_A2, { tags: ['projecttagword'] }),
      fact('a3', 'Gamma plain text', '2026-01-04T00:00:00.000Z'),
    ]);

    const report = await run(source, { apply: true });

    expect(actionOf(report, 'a1')).toBe('refused');
    expect(actionOf(report, 'a2')).toBe('refused');
    expect(report.failures.map((failure) => failure.id).sort()).toEqual(['a1', 'a2']);
    expect(readAllPages(libraryRoot()).map((page) => page.frontmatter.imported_from?.id)).toEqual(['a3']);
  });

  it('a row excluded by a tag keeps its page and its journal entry, is held, and a repeat run does not withdraw it', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    const tagged = snapshot([a1(), fact('a2', 'Beta fact text', CREATED_A2, { tags: ['hold'] })]);

    const report = await run(tagged, { apply: true, verify: true, excludeTags: ['hold'] });

    expect(report.held).toEqual([{ id: 'a2', reason: expect.stringContaining('excluded by tag') }]);
    expect(actionOf(report, 'a2')).toBe('held');
    expect(pageById('a2').frontmatter.lifecycle).toBeUndefined();
    expect(journalKeysOfDb()).toHaveLength(2);
    expect(report.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(tagged, { excludeTags: ['hold'] });
  });

  it('an unreadable row keeps its page and is listed as dropped, and an unreadable row with no id holds its whole table', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });

    const withId = { ...snapshot([a1()]), skipped: [{ table: 'facts', id: 'a2', reason: 'tags are not JSON' }] };
    const byId = await run(withId, { apply: true, verify: true });
    expect(byId.held).toEqual([{ id: 'a2', reason: expect.stringContaining('unreadable') }]);
    expect(byId.dropped).toEqual([{ table: 'facts', id: 'a2', reason: 'tags are not JSON' }]);
    expect(byId.verifyDiffs).toEqual([]);
    expect(pageById('a2').frontmatter.lifecycle).toBeUndefined();

    const noId = { ...snapshot([a1()]), skipped: [{ table: 'facts', id: null, reason: 'a row without id' }] };
    const byTable = await run(noId, { apply: true, verify: true });
    expect(actionOf(byTable, 'a2')).toBe('held');
    expect(byTable.verifyDiffs).toEqual([]);
    expect(pageById('a2').frontmatter.lifecycle).toBeUndefined();
  });

  it('a page withdrawn by an earlier import comes back when its entry is active again', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    await run(snapshot([a1()]), { apply: true });
    expect(pageById('a2').frontmatter.lifecycle).toBe('withdrawn');

    const back = await run(snapshot([a1(), a2()]), { apply: true, verify: true });

    expect(actionOf(back, 'a2')).toBe('restore');
    expect(pageById('a2').frontmatter.lifecycle).toBeUndefined();
    expect(back.verifyDiffs).toEqual([]);
  });

  it('a page withdrawn for another reason is not restored, and --verify reports it as kept by the user', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    const page = pageById('a2');
    writePageUnsafe(libraryRoot(), {
      ...page,
      frontmatter: { ...page.frontmatter, lifecycle: 'withdrawn', lifecycle_at: CREATED_A2, lifecycle_reason: 'withdrawn by hand' },
    }, { op: 'withdraw', requestId: 'req-manual-withdraw', at: CREATED_A2 });

    const report = await run(snapshot([a1(), a2()]), { apply: true, verify: true });

    expect(actionOf(report, 'a2')).toBe('kept-by-user');
    expect(pageById('a2').frontmatter.lifecycle).toBe('withdrawn');
    expect(report.verifyDiffs?.some((line) => line.startsWith('a2: kept-by-user'))).toBe(true);
  });

  it('a replacement the database no longer names is undone, and the older page comes back', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const older = old1('new1');
    await run(snapshot([older, new1()], [{ from: 'old1', to: 'new1' }]), { apply: true });
    expect(pageById('old1').frontmatter.lifecycle).toBe('superseded');

    const reverted = snapshot([old1(), new1()]);
    const report = await run(reverted, { apply: true, verify: true });

    expect(actionOf(report, 'old1')).toBe('restore');
    expect(pageById('old1').frontmatter.lifecycle).toBeUndefined();
    expect(pageById('new1').frontmatter.supersedes ?? []).toEqual([]);
    expect(report.verifyDiffs).toEqual([]);
  });

  it('a replacement the user undid is not applied again, and it is reported', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const source = snapshot([old1('new1'), new1()], [{ from: 'old1', to: 'new1' }]);
    await run(source, { apply: true });
    const [receipt] = receiptIds('reverie-');
    runWikiLifecycle(libraryRoot(), { action: 'undo', target: receipt, requestId: 'req-undo-by-user', reason: 'wrong replacement' });

    const again = await run(source, { apply: true, verify: true });

    expect(again.replacements.applied).toBe(0);
    expect(again.replacements.blocked.some((block) => block.reason.includes('undone by the user'))).toBe(true);
    expect(pageById('old1').frontmatter.lifecycle).toBeUndefined();
    expect(again.verifyDiffs?.some((line) => line.includes('undone by the user'))).toBe(true);
  });

  it('an update needs OMC_WIKI_HISTORY=1: the preview says so, and the apply writes nothing', async () => {
    await run(snapshot([a1()]), { apply: true });
    const before = bytesOfLibrary();
    const changed = snapshot([fact('a1', 'Alpha fact, new source', CREATED_A1)]);

    const preview = await run(changed);
    expect(preview.historyRequired).toBe(true);
    expect(actionOf(preview, 'a1')).toBe('update');

    await expect(run(changed, { apply: true })).rejects.toThrow('OMC_WIKI_HISTORY=1');
    expect(bytesOfLibrary()).toEqual(before);
  });

  it('a page changed after the plan, between two batches, is not overwritten and is listed as a failure', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    const changed = snapshot([fact('a1', 'Alpha changed source', CREATED_A1), fact('a2', 'Beta changed source', CREATED_A2)]);
    const path = join(getWikiDir(libraryRoot()), mappedName(snapshot([a2()]), 'a2'));

    const report = await run(changed, {
      apply: true,
      batchItems: 1,
      afterBatch: (batch) => {
        if (batch === 1) writeFileSync(path, readFileSync(path, 'utf8').replace('Beta fact text', 'Hand edited text'));
      },
    });

    expect(report.failures).toEqual([expect.objectContaining({ id: 'a2', action: 'update' })]);
    expect(readFileSync(path, 'utf8')).toContain('Hand edited text');
    expect(pageById('a1').content).toBe('Alpha changed source');
  });

  it('a superseded or unreadable row is listed as dropped, and a dropped row is not a difference of --verify', async () => {
    const older = a1To('ghost');
    const source = snapshot([older], [{ from: 'a1', to: 'ghost' }]);

    const report = await run(source, { apply: true, verify: true });

    expect(report.dropped).toEqual([expect.objectContaining({ table: 'facts', id: 'a1' })]);
    expect(report.verifyDiffs).toEqual([]);
  });

  it('episodes and entities are imported as pages next to facts', async () => {
    const episode: ReverieEpisode = {
      id: 'e1',
      key: stableKey('episode', 'e1', CREATED_A1),
      situation: 'Deploy failed',
      action: 'Rolled back',
      outcome: null,
      preemptive: null,
      contentHash: 'hash-e1',
      createdAt: CREATED_A1,
      accessedAt: null,
      tags: [],
    };
    const entity: ReverieEntity = { id: 'n1', name: 'Wojtek', entityType: 'person', createdAt: CREATED_A1 };

    const report = await run({ ...snapshot([a1()]), episodes: [episode], entities: [entity] }, { apply: true });

    expect(report.written).toBe(3);
    expect(readAllPages(libraryRoot()).map((page) => page.frontmatter.imported_from?.id).sort()).toEqual(['a1', 'e1', 'n1']);
  });

  it('an imported page is found by the library index after an apply', async () => {
    const report = await run(snapshot([a1()]), { apply: true });

    expect(report.indexError).toBeNull();
    expect(existsSync(globalIndexPath())).toBe(true);
    const found = await searchGlobalLibrary('alpha', { limit: 5 });
    expect(found?.matches.map((match) => match.doc.title)).toEqual([pageById('a1').frontmatter.title]);
  });

  it('a secret in a tag marks the entry by its id, and the value is not reported', async () => {
    const secret = 'sk-ant-api03-' + 'A'.repeat(20);
    const source = snapshot([fact('a1', 'Alpha fact text', CREATED_A1, { tags: [secret] })]);

    const report = await run(source, { apply: true });

    expect(report.secretIds).toEqual(['a1']);
    expect(JSON.stringify(report)).not.toContain(secret);
  });

  it('a replacement the library refuses is listed as a failure with its action, and the page keeps its state', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([old1(), new1()]), { apply: true });
    const path = join(getWikiDir(libraryRoot()), mappedName(snapshot([old1()]), 'old1'));
    const replacing = snapshot(
      [old1(), new1(), fact('a3', 'Gamma plain text', '2026-01-04T00:00:00.000Z')],
      [{ from: 'old1', to: 'new1' }],
    );

    const report = await run(replacing, {
      apply: true,
      batchItems: 1,
      afterBatch: (batch) => {
        // The page changes after the plan, so its replacement no longer matches the plan and the library refuses it.
        if (batch === 1) writeFileSync(path, readFileSync(path, 'utf8').replace('Old rule text', 'Hand edited old text'));
      },
    });

    expect(report.failures).toEqual([expect.objectContaining({ id: 'old1', action: 'supersede' })]);
    expect(report.replacements.blocked.some((block) => block.from === 'old1' && block.reason.includes('refused'))).toBe(true);
    expect(lifecycleOf('old1')).toBeUndefined();
    expect(readAllPages(libraryRoot()).some((page) => page.frontmatter.imported_from?.id === 'a3')).toBe(true);
  });

  it('a replacement is still set when the new text of the replaced entry is refused, and the old page is hidden', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    process.env.OMC_MEMORY_GUARD = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    addBlacklistEntry(libraryRoot(), { pattern: 'forbidden library phrase', kind: 'substring', reason: 'test' });
    const replacing = snapshot(
      [fact('a1', 'Text with a Forbidden Library Phrase inside', CREATED_A1), a2()],
      [{ from: 'a1', to: 'a2' }],
    );

    const report = await run(replacing, { apply: true });

    expect(report.failures).toEqual([expect.objectContaining({ id: 'a1', action: 'update' })]);
    expect(report.replacements.applied).toBe(1);
    expect(report.replacements.blocked).toEqual([]);
    expect(lifecycleOf('a1')).toBe('superseded');
    expect(supersededByOf('a1')).toBe(pageById('a2').filename);
    expect(pageById('a1').content).toContain('Alpha fact text');
    await expectRepeatChangesNothing(replacing);
  });

  // Each scenario runs the database in order, and ends with a repeat that changes no file.

  it('a new target of a replacement is set in one step, and the old target drops the link', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const toX = snapshot([a1To('x1'), x1(), y1()], [{ from: 'a1', to: 'x1' }]);
    const toY = snapshot([a1To('y1'), x1(), y1()], [{ from: 'a1', to: 'y1' }]);
    await run(toX, { apply: true });

    const report = await run(toY, { apply: true, verify: true });

    expect(report.replacements.applied).toBe(1);
    expect(lifecycleOf('a1')).toBe('superseded');
    expect(supersededByOf('a1')).toBe(pageById('y1').filename);
    expect(supersedesOf('y1')).toEqual([pageById('a1').filename]);
    expect(supersedesOf('x1')).toEqual([]);
    expect(report.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(toY);
  });

  it('the database takes a replacement back: the page is restored, and a target changed since is still written', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1To('x1'), x1()], [{ from: 'a1', to: 'x1' }]), { apply: true });
    const changed = snapshot([a1(), x1('Target text changed since')]);

    const report = await run(changed, { apply: true, verify: true });

    expect(actionOf(report, 'a1')).toBe('restore');
    // a1 loses its replacement link and x1 has new text: both pages are written.
    expect(report.written).toBe(2);
    expect(lifecycleOf('a1')).toBeUndefined();
    expect(supersedesOf('x1')).toEqual([]);
    expect(pageById('x1').content).toContain('Target text changed since');
    expect(report.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(changed);
  });

  it('a replacement that comes back after it was taken back gets a new request id', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const replacing = snapshot([a1To('x1'), x1()], [{ from: 'a1', to: 'x1' }]);
    await run(replacing, { apply: true });
    await run(snapshot([a1(), x1()]), { apply: true });

    const back = await run(replacing, { apply: true, verify: true });

    expect(back.replacements.applied).toBe(1);
    expect(lifecycleOf('a1')).toBe('superseded');
    expect(supersededByOf('a1')).toBe(pageById('x1').filename);
    expect(new Set(receiptIds('reverie-')).size).toBe(3);
    expect(back.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(replacing);
  });

  it('a withdrawn entry that comes back is active again, with no replacement link', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    await run(snapshot([a1()]), { apply: true });
    expect(lifecycleOf('a2')).toBe('withdrawn');

    const back = await run(snapshot([a1(), a2()]), { apply: true, verify: true });

    expect(actionOf(back, 'a2')).toBe('restore');
    expect(lifecycleOf('a2')).toBeUndefined();
    expect(supersededByOf('a2')).toBeUndefined();
    expect(supersedesOf('a2')).toEqual([]);
    expect(back.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(snapshot([a1(), a2()]));
  });

  it('a to b to c with b gone and a active again: a is set active, b stays superseded by c', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const chain = snapshot([a1To('b1'), b1('c1'), c1()], [{ from: 'a1', to: 'b1' }, { from: 'b1', to: 'c1' }]);
    await run(chain, { apply: true });
    const gone = snapshot([a1(), c1()]);

    const report = await run(gone, { apply: true, verify: true });

    expect(actionOf(report, 'a1')).toBe('restore');
    expect(lifecycleOf('a1')).toBeUndefined();
    expect(lifecycleOf('b1')).toBe('superseded');
    expect(supersededByOf('b1')).toBe(pageById('c1').filename);
    expect(supersedesOf('b1')).toEqual([]);
    expect(supersedesOf('c1')).toEqual([pageById('b1').filename]);
    expect(report.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(gone);
  });

  it('a to b to c with b gone and a still naming b: a keeps its replacement, matched by id', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const chain = snapshot([a1To('b1'), b1('c1'), c1()], [{ from: 'a1', to: 'b1' }, { from: 'b1', to: 'c1' }]);
    await run(chain, { apply: true });
    const dangling = snapshot([a1To('b1'), c1()], [{ from: 'a1', to: 'b1' }]);

    const report = await run(dangling, { apply: true, verify: true });

    expect(lifecycleOf('a1')).toBe('superseded');
    expect(supersededByOf('a1')).toBe(pageById('b1').filename);
    expect(report.replacements.applied).toBe(0);
    expect(report.dropped).toEqual([]);
    expect(report.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(dangling);
  });

  it('a to b to c with b gone and a now naming c: a is set to c, and b keeps its state', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const chain = snapshot([a1To('b1'), b1('c1'), c1()], [{ from: 'a1', to: 'b1' }, { from: 'b1', to: 'c1' }]);
    await run(chain, { apply: true });
    const toC = snapshot([a1To('c1'), c1()], [{ from: 'a1', to: 'c1' }]);

    const report = await run(toC, { apply: true, verify: true });

    expect(report.replacements.applied).toBe(1);
    expect(supersededByOf('a1')).toBe(pageById('c1').filename);
    expect(supersedesOf('b1')).toEqual([]);
    expect(supersedesOf('c1')).toEqual([pageById('a1').filename, pageById('b1').filename].sort());
    expect(lifecycleOf('b1')).toBe('superseded');
    expect(report.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(toC);
  });

  it('a replacement that returns while its target is already replaced by another fact is set again', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const both = snapshot([a1To('b1'), b1('c1'), c1()], [{ from: 'a1', to: 'b1' }, { from: 'b1', to: 'c1' }]);
    const onlyBC = snapshot([a1(), b1('c1'), c1()], [{ from: 'b1', to: 'c1' }]);
    await run(both, { apply: true });
    await run(onlyBC, { apply: true });
    expect(lifecycleOf('a1')).toBeUndefined();

    const back = await run(both, { apply: true, verify: true });

    expect(back.replacements.applied).toBe(1);
    expect(lifecycleOf('a1')).toBe('superseded');
    expect(supersededByOf('a1')).toBe(pageById('b1').filename);
    expect(lifecycleOf('b1')).toBe('superseded');
    expect(supersededByOf('b1')).toBe(pageById('c1').filename);
    expect(supersedesOf('b1')).toEqual([pageById('a1').filename]);
    expect(back.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(both);
  });

  it('two pages replaced by one fact, and the database takes back only the first', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const both = snapshot([a1To('x1'), d1('x1'), x1()], [{ from: 'a1', to: 'x1' }, { from: 'd1', to: 'x1' }]);
    const onlyD = snapshot([a1(), d1('x1'), x1()], [{ from: 'd1', to: 'x1' }]);
    await run(both, { apply: true });

    const report = await run(onlyD, { apply: true, verify: true });

    expect(actionOf(report, 'a1')).toBe('restore');
    expect(lifecycleOf('a1')).toBeUndefined();
    expect(lifecycleOf('d1')).toBe('superseded');
    expect(supersededByOf('d1')).toBe(pageById('x1').filename);
    expect(supersedesOf('x1')).toEqual([pageById('d1').filename]);
    expect(report.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(onlyD);
  });

  it('an older copy under another path, then the current database, bring the states back to the start', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const older = join(project, OLDER_DB);
    // The older copy's journal already knows both entries: it is imported in full first.
    await run(snapshot([a1(), x1()]), { apply: true, dbPath: older });
    const current = snapshot([a1To('x1'), x1()], [{ from: 'a1', to: 'x1' }]);
    await run(current, { apply: true });
    const start = { a1: lifecycleOf('a1'), a1By: supersededByOf('a1'), x1: lifecycleOf('x1'), x1By: supersedesOf('x1') };

    const copy = await run(snapshot([a1()]), { apply: true, dbPath: older });
    expect(actionOf(copy, 'a1')).toBe('restore');
    expect(lifecycleOf('a1')).toBeUndefined();
    expect(lifecycleOf('x1')).toBe('withdrawn');

    const back = await run(current, { apply: true, verify: true });
    expect(actionOf(back, 'x1')).toBe('restore');
    expect(
      { a1: lifecycleOf('a1'), a1By: supersededByOf('a1'), x1: lifecycleOf('x1'), x1By: supersedesOf('x1') },
    ).toEqual(start);
    expect(back.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(current);
  });

  it('the user undoes a replacement, an older copy runs, and the current database keeps it undone', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const current = snapshot([a1(), x1()], [{ from: 'a1', to: 'x1' }]);
    await run(current, { apply: true });
    runWikiLifecycle(libraryRoot(), {
      action: 'undo',
      target: receiptIds('reverie-')[0],
      requestId: 'req-undo-row-19',
      reason: 'wrong replacement',
    });

    const copy = await run(snapshot([a1()]), { apply: true, dbPath: join(project, OLDER_DB) });
    expect(actionOf(copy, 'a1')).toBeUndefined();
    expect(lifecycleOf('a1')).toBeUndefined();

    const again = await run(current, { apply: true, verify: true });

    expect(lifecycleOf('a1')).toBeUndefined();
    expect(again.replacements.blocked).toEqual([expect.objectContaining({ from: 'a1', reason: expect.stringContaining('undone by the user') })]);
    expect(again.verifyDiffs?.some((line) => line.includes('undone by the user'))).toBe(true);
    await expectRepeatChangesNothing(current);
  });

  it('the user undoes a withdrawal, and the next run keeps the page active and reports kept-by-user', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    await run(snapshot([a1()]), { apply: true });
    runWikiLifecycle(libraryRoot(), {
      action: 'undo',
      target: receiptIds('reverie-')[0],
      requestId: 'req-undo-row-21',
      reason: 'still needed',
    });
    // The database no longer holds a2, and the page is active again: the user undid the withdrawal.
    const withoutA2 = snapshot([a1()]);

    const report = await run(withoutA2, { apply: true, verify: true });

    expect(actionOf(report, 'a2')).toBe('kept-by-user');
    expect(report.items.find((item) => item.id === 'a2')?.reason).toContain('undone by the user');
    expect(lifecycleOf('a2')).toBeUndefined();
    expect(report.verifyDiffs?.some((line) => line.startsWith('a2: kept-by-user'))).toBe(true);
    await expectRepeatChangesNothing(withoutA2);
  });

  it('a page withdrawn by hand keeps its bytes when the source changed, and the state is kept by the user', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    const page = pageById('a2');
    writePageUnsafe(libraryRoot(), {
      ...page,
      frontmatter: { ...page.frontmatter, lifecycle: 'withdrawn', lifecycle_at: CREATED_A2, lifecycle_reason: 'withdrawn by hand' },
    }, { op: 'withdraw', requestId: 'req-row-22', at: CREATED_A2 });
    const path = join(getWikiDir(libraryRoot()), page.filename);
    const before = readFileSync(path, 'utf8');
    const changed = snapshot([a1(), fact('a2', 'Beta changed source', CREATED_A2)]);

    const report = await run(changed, { apply: true, verify: true });

    expect(actionOf(report, 'a2')).toBe('kept-by-user');
    expect(report.written).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(lifecycleOf('a2')).toBe('withdrawn');
    await expectRepeatChangesNothing(changed);
  });

  it('a page the user removed is not made again, and a run that has its row reports removed-in-omc', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    rmSync(join(getWikiDir(libraryRoot()), mappedName(snapshot([a2()]), 'a2')));

    const without = await run(snapshot([a1()]), { apply: true });
    expect(without.items.some((item) => item.id === 'a2')).toBe(false);
    expect(listPages(libraryRoot())).toEqual([mappedName(snapshot([a1()]), 'a1')]);

    const withRow = await run(snapshot([a1(), a2()]), { apply: true, verify: true });
    expect(actionOf(withRow, 'a2')).toBe('removed-in-omc');
    expect(listPages(libraryRoot())).toEqual([mappedName(snapshot([a1()]), 'a1')]);
    await expectRepeatChangesNothing(snapshot([a1(), a2()]));
  });

  it('the new text of a replaced fact is written, and its lifecycle and replacement link do not change', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const replacing = snapshot([a1To('x1'), x1()], [{ from: 'a1', to: 'x1' }]);
    await run(replacing, { apply: true });
    const target = pageById('x1').filename;
    const changed = snapshot(
      [fact('a1', 'Alpha changed text', CREATED_A1, { supersededBy: 'x1' }), x1()],
      [{ from: 'a1', to: 'x1' }],
    );

    const report = await run(changed, { apply: true, verify: true });

    expect(report.written).toBe(1);
    expect(pageById('a1').content).toContain('Alpha changed text');
    expect(lifecycleOf('a1')).toBe('superseded');
    expect(supersededByOf('a1')).toBe(target);
    expect(report.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(changed);
  });

  it('a target left out by an excluded tag keeps the replacement of its old page, which is not dropped', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const replacing = snapshot([a1To('x1'), x1()], [{ from: 'a1', to: 'x1' }]);
    await run(replacing, { apply: true });
    const tagged = snapshot([a1To('x1'), fact('x1', 'Target rule text', X1_CREATED, { tags: ['hold'] })], [{ from: 'a1', to: 'x1' }]);

    const held = await run(tagged, { apply: true, excludeTags: ['hold'] });

    expect(actionOf(held, 'x1')).toBe('held');
    expect(lifecycleOf('a1')).toBe('superseded');
    expect(supersededByOf('a1')).toBe(pageById('x1').filename);
    expect(held.dropped).toEqual([]);
    expect(held.held).toEqual(expect.arrayContaining([{ id: 'a1', reason: expect.stringContaining('excluded by tag') }]));
    await expectRepeatChangesNothing(tagged, { excludeTags: ['hold'] });

    const untagged = await run(replacing, { apply: true, verify: true });
    expect(untagged.replacements.applied).toBe(0);
    expect(lifecycleOf('a1')).toBe('superseded');
    expect(supersededByOf('a1')).toBe(pageById('x1').filename);
    expect(untagged.dropped).toEqual([]);
    expect(untagged.verifyDiffs).toEqual([]);
  });

  it('an excluded entry with a mention, a link and a replacement is not dropped, and --verify finds no difference', async () => {
    const source: ReverieSnapshot = {
      ...snapshot([fact('a1', 'Alpha fact text', CREATED_A1, { supersededBy: 'a2', tags: ['hold'] }), a2()], [{ from: 'a1', to: 'a2' }]),
      entities: [{ id: 'e1', name: 'Gamma entity', entityType: 'project', createdAt: '2026-02-06T00:00:00.000Z' }],
      mentions: [{ memoryId: 'a1', entityId: 'e1', role: null }],
      edges: [{ srcId: 'a1', dstId: 'a2', edgeType: 'related', weight: null, createdAt: CREATED_A1 }],
      legacyLinks: [{ factId: 'a1', episodeId: 'ep1', linkType: 'evidence' }],
    };

    const report = await run(source, { apply: true, verify: true, excludeTags: ['hold'] });

    expect(report.dropped).toEqual([]);
    expect(report.failures).toEqual([]);
    expect(report.verifyDiffs).toEqual([]);
    expect(readAllPages(libraryRoot()).map((page) => page.frontmatter.imported_from?.id).sort()).toEqual(['a2', 'e1']);
    await expectRepeatChangesNothing(source, { excludeTags: ['hold'] });
  });

  it('a mention of a row that is not in the database is still dropped beside an excluded entry with a mention', async () => {
    const source: ReverieSnapshot = {
      ...snapshot([fact('a1', 'Alpha fact text', CREATED_A1, { tags: ['hold'] }), a2()]),
      entities: [{ id: 'e1', name: 'Gamma entity', entityType: 'project', createdAt: '2026-02-06T00:00:00.000Z' }],
      mentions: [
        { memoryId: 'a1', entityId: 'e1', role: null },
        { memoryId: 'ghost', entityId: 'e1', role: null },
      ],
    };

    const report = await run(source, { apply: true, verify: true, excludeTags: ['hold'] });

    expect(report.dropped).toEqual([expect.objectContaining({ table: 'entity_mentions', id: 'ghost' })]);
    expect(report.verifyDiffs).toEqual([]);
  });

  it('a fact replaced by an excluded fact is listed as held, is not dropped, and is not marked as replaced', async () => {
    const replacing = snapshot([a1To('x1'), x1('Target rule text', { tags: ['hold'] })], [{ from: 'a1', to: 'x1' }]);

    const report = await run(replacing, { apply: true, verify: true, excludeTags: ['hold'] });

    expect(report.held).toEqual([{ id: 'a1', reason: expect.stringContaining('excluded by tag') }]);
    expect(report.dropped).toEqual([]);
    expect(report.verifyDiffs).toEqual([]);
    expect(supersededByOf('a1')).toBeUndefined();
    await expectRepeatChangesNothing(replacing, { excludeTags: ['hold'] });
  });

  it('a replacement loop is left out, both pages stay active, and the loop is listed as dropped', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const loop = snapshot(
      [a1To('a2'), fact('a2', 'Beta fact text', CREATED_A2, { supersededBy: 'a1' })],
      [{ from: 'a1', to: 'a2' }, { from: 'a2', to: 'a1' }],
      [['a1', 'a2']],
    );

    const report = await run(loop, { apply: true });

    expect(lifecycleOf('a1')).toBeUndefined();
    expect(lifecycleOf('a2')).toBeUndefined();
    expect(report.dropped.map((entry) => entry.id).sort()).toEqual(['a1', 'a2']);
    expect(report.replacements.applied).toBe(0);
    await expectRepeatChangesNothing(loop);
  });

  it('a text changed by hand is not withdrawn or replaced, and the replacement is blocked', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    const path = join(getWikiDir(libraryRoot()), mappedName(snapshot([a1()]), 'a1'));
    writeFileSync(path, readFileSync(path, 'utf8').replace('Alpha fact text', 'Hand edited text'));

    const absent = await run(snapshot([a2()]), { apply: true });
    expect(actionOf(absent, 'a1')).toBe('conflict');
    expect(lifecycleOf('a1')).toBeUndefined();

    const replaced = snapshot([a1To('a2'), a2()], [{ from: 'a1', to: 'a2' }]);
    const report = await run(replaced, { apply: true });
    expect(report.replacements.blocked).toEqual([expect.objectContaining({ from: 'a1', reason: expect.stringContaining('changed by hand') })]);
    expect(lifecycleOf('a1')).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toContain('Hand edited text');
    await expectRepeatChangesNothing(replaced);
  });

  it('a page withdrawn by the import and edited by hand comes back active, and its text is kept', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1(), a2()]), { apply: true });
    await run(snapshot([a2()]), { apply: true });
    expect(lifecycleOf('a1')).toBe('withdrawn');
    const path = join(getWikiDir(libraryRoot()), mappedName(snapshot([a1()]), 'a1'));
    writeFileSync(path, readFileSync(path, 'utf8').replace('Alpha fact text', 'Hand edited text'));

    const back = await run(snapshot([a1(), a2()]), { apply: true, verify: true });

    expect(actionOf(back, 'a1')).toBe('restore');
    expect(lifecycleOf('a1')).toBeUndefined();
    expect(readFileSync(path, 'utf8')).toContain('Hand edited text');
    expect(back.items.some((item) => item.id === 'a1' && item.action === 'changed-by-hand')).toBe(true);
    await expectRepeatChangesNothing(snapshot([a1(), a2()]));
  });

  it('an interruption before the page is written resumes the same request from the journal', async () => {
    const { backup, request, replacing } = await replacementInterrupted();
    rmSync(home, { recursive: true, force: true });
    cpSync(backup, home, { recursive: true });
    writePending(old1().key, request);

    const resumed = await run(replacing, { apply: true, verify: true });

    expect(receiptIds(request.requestId)).toHaveLength(1);
    expect(supersededByOf('old1')).toBe(pageById('new1').filename);
    expect(supersedesOf('new1')).toEqual([pageById('old1').filename]);
    expect(journalOf().pending).toBeNull();
    expect(resumed.failures).toEqual([]);
    expect(resumed.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(replacing);
  });

  it('an interruption after the page is written, before its receipt, is completed under the same request id', async () => {
    const { backup, request, replacing } = await replacementInterrupted();
    const wiki = getWikiDir(libraryRoot());
    restoreFrom(backup, [reverieJournalFile(), join(wiki, mappedName(replacing, 'new1'))]);
    rmSync(join(wiki, RECEIPTS_DIR, `${request.requestId}.json`));
    writePending(old1().key, request);

    const resumed = await run(replacing, { apply: true, verify: true });

    expect(receiptIds(request.requestId)).toHaveLength(1);
    expect(supersedesOf('new1')).toEqual([pageById('old1').filename]);
    expect(journalOf().pending).toBeNull();
    expect(resumed.failures).toEqual([]);
    expect(resumed.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(replacing);
  });

  it('an interruption after the receipt, before the journal, records the state without touching the pages', async () => {
    const { backup, request, replacing } = await replacementInterrupted();
    restoreFrom(backup, [reverieJournalFile()]);
    writePending(old1().key, request);

    const resumed = await run(replacing, { apply: true, verify: true });

    expect(receiptIds(request.requestId)).toHaveLength(1);
    expect(supersedesOf('new1')).toEqual([pageById('old1').filename]);
    expect(journalOf().pending).toBeNull();
    expect(journalOf().states[old1().key]).toEqual({ kind: 'superseded', by: pageById('new1').filename });
    expect(resumed.failures).toEqual([]);
    expect(resumed.verifyDiffs).toEqual([]);
    await expectRepeatChangesNothing(replacing);
  });
});

describe('omc memory import --from reverie: origin and approvals', () => {
  it('--as-owner gives a new page the owner origin, and approves nothing', async () => {
    const report = await run(snapshot([a1()]), { apply: true, asOwner: true });

    expect(report.written).toBe(1);
    expect(pageById('a1').frontmatter.origin).toBe('owner');
    expect(report.approved).toBe(0);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).size).toBe(0);
  });

  it('without --as-owner a new page keeps the imported origin', async () => {
    await run(snapshot([a1()]), { apply: true });

    expect(pageById('a1').frontmatter.origin).toBe('imported');
  });

  it('an update keeps the owner origin that a later import does not change', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    await run(snapshot([a1()]), { apply: true, asOwner: true });
    const report = await run(snapshot([fact('a1', 'Alpha fact text, revised', CREATED_A1)]), { apply: true });

    expect(report.written).toBe(1);
    expect(report.items.map((item) => item.action)).toEqual(['update']);
    expect(pageById('a1').content).toContain('revised');
    expect(pageById('a1').frontmatter.origin).toBe('owner');
  });

  it('--approve approves each page the preview showed, with the sum it showed', async () => {
    const preview = await run(snapshot([a1(), a2()]));
    const report = await run(snapshot([a1(), a2()]), { apply: true, approve: true, shown: preview.sums });

    expect(preview.sums).toHaveLength(2);
    expect(report.approved).toBe(2);
    expect(report.failures).toEqual([]);
    const approved = approvedHashesUnder(GLOBAL_STORAGE_KEY);
    for (const sum of preview.sums) expect(approved.get(sum.filename)).toBe(sum.sha256);
  });

  it('a page changed after the preview gets no approval and is listed as a failure', async () => {
    const preview = await run(snapshot([a1()]));
    const changed = snapshot([fact('a1', 'Alpha changed after the preview', CREATED_A1)]);
    const report = await run(changed, { apply: true, approve: true, shown: preview.sums });

    expect(report.written).toBe(1);
    expect(report.approved).toBe(0);
    expect(report.failures).toEqual([expect.objectContaining({ action: 'approve' })]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).size).toBe(0);
  });

  it('a refused new replaced fact is reported once, and its replacement is blocked by that refusal', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    process.env.OMC_MEMORY_GUARD = '1';
    addBlacklistEntry(libraryRoot(), { pattern: 'forbidden library phrase', kind: 'substring', reason: 'test' });
    const source = snapshot(
      [fact('a1', 'Text with a Forbidden Library Phrase inside', CREATED_A1, { supersededBy: 'x1' }), x1()],
      [{ from: 'a1', to: 'x1' }],
    );
    const report = await run(source, { apply: true });

    expect(report.failures).toEqual([expect.objectContaining({ id: 'a1', action: 'create' })]);
    expect(report.replacements.blocked).toEqual([expect.objectContaining({ from: 'a1' })]);
  });

  it('--approve holds the sum of the file as written, and the revision the history adds does not block it', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const preview = await run(snapshot([a1()]));
    const report = await run(snapshot([a1()]), { apply: true, approve: true, shown: preview.sums });
    const page = pageById('a1');
    const fileSha = createHash('sha256').update(readFileSync(join(getWikiDir(libraryRoot()), page.filename))).digest('hex');

    expect(report.approved).toBe(1);
    expect(report.failures).toEqual([]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).get(page.filename)).toBe(fileSha);
  });

  it('--approve holds for a page that a replacement links back to, and for the page it replaces', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const source = snapshot([a1To('x1'), x1()], [{ from: 'a1', to: 'x1' }]);
    const preview = await run(source);
    const report = await run(source, { apply: true, approve: true, shown: preview.sums });

    expect(supersedesOf('x1')).toEqual([pageById('a1').filename]);
    expect(report.approved).toBe(2);
    expect(report.failures).toEqual([]);
    const approved = approvedHashesUnder(GLOBAL_STORAGE_KEY);
    for (const id of ['a1', 'x1']) {
      const { filename } = pageById(id);
      expect(approved.get(filename)).toBe(shaOfLibraryFile(filename));
    }
  });

  it('--as-owner with --approve gives the new page the owner origin and approves it', async () => {
    const preview = await run(snapshot([a1()]), { asOwner: true });
    const report = await run(snapshot([a1()]), { apply: true, asOwner: true, approve: true, shown: preview.sums });
    const { filename } = pageById('a1');

    expect(pageById('a1').frontmatter.origin).toBe('owner');
    expect(report.approved).toBe(1);
    expect(report.failures).toEqual([]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).get(filename)).toBe(shaOfLibraryFile(filename));
  });

  it('--as-owner gives the owner origin only to the new pages the preview showed, when the library changed after it', async () => {
    const preview = await run(snapshot([a1()]), { asOwner: true });
    const report = await run(snapshot([a1(), a2()]), { apply: true, asOwner: true, approve: true, shown: preview.sums });

    expect(pageById('a1').frontmatter.origin).toBe('owner');
    expect(pageById('a2').frontmatter.origin).toBe('imported');
    expect(report.approved).toBe(1);
    expect(report.failures).toEqual([expect.objectContaining({ id: mappedName(snapshot([a2()]), 'a2'), action: 'approve' })]);
  });

  it('pages written before a run stops between batches are approved too, and the next run approves the rest', async () => {
    const source = snapshot([a1(), a2()]);
    const preview = await run(source);
    await expect(run(source, {
      apply: true,
      approve: true,
      shown: preview.sums,
      batchItems: 1,
      afterBatch: (batch) => {
        if (batch === 1) throw new Error('interrupted');
      },
    })).rejects.toThrow('interrupted');
    const [first] = listPages(libraryRoot());
    expect(listPages(libraryRoot())).toHaveLength(1);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).get(first)).toBe(shaOfLibraryFile(first));

    const again = await run(source);
    const resumed = await run(source, { apply: true, approve: true, shown: again.sums });

    expect(resumed.written).toBe(1);
    expect(resumed.approved).toBe(1);
    expect(resumed.failures).toEqual([]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).size).toBe(2);
  });

  it('--approve gives no approval to a page whose replacing entry an excluded tag leaves out', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const replacing = snapshot([a1To('x1'), x1('Target rule text', { tags: ['hold'] })], [{ from: 'a1', to: 'x1' }]);
    const preview = await run(replacing, { excludeTags: ['hold'] });
    const report = await run(replacing, { apply: true, approve: true, shown: preview.sums, excludeTags: ['hold'] });

    expect(report.held).toEqual([{ id: 'a1', reason: expect.stringContaining('excluded by tag') }]);
    expect(report.approved).toBe(0);
    expect(report.failures).toEqual([]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).size).toBe(0);
    expect(lifecycleOf('a1')).toBeUndefined();
  });

  it('--approve gives no approval to a page whose replacement is blocked, and a repeat run changes nothing', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const replacing = snapshot([a1To('x1'), x1()], [{ from: 'a1', to: 'x1' }]);
    await writePage(libraryRoot(), userPage(mappedName(replacing, 'x1'), 'Mine', 'My own text'));
    const preview = await run(replacing);
    const report = await run(replacing, { apply: true, approve: true, shown: preview.sums });

    expect(actionOf(report, 'x1')).toBe('name-taken');
    expect(report.replacements.blocked).toEqual([expect.objectContaining({ from: 'a1' })]);
    expect(lifecycleOf('a1')).toBeUndefined();
    expect(report.approved).toBe(0);
    expect(report.failures).toEqual([]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).size).toBe(0);
    await expectRepeatChangesNothing(replacing, { approve: true, shown: preview.sums });
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).size).toBe(0);
  });

  it('the sums of a page the run does not approve are marked held, and the approval covers only the others', async () => {
    process.env.OMC_WIKI_HISTORY = '1';
    const replacing = snapshot([a1To('x1'), x1('Target rule text', { tags: ['hold'] }), a2()], [{ from: 'a1', to: 'x1' }]);
    const preview = await run(replacing, { excludeTags: ['hold'] });
    const sumOf = (id: string) => preview.sums.find((sum) => sum.filename === mappedName(replacing, id));

    expect(sumOf('a1')).toEqual({ filename: mappedName(replacing, 'a1'), sha256: expect.any(String), held: true });
    expect(sumOf('a2')).toEqual({ filename: mappedName(replacing, 'a2'), sha256: expect.any(String) });

    const report = await run(replacing, { apply: true, approve: true, shown: preview.sums, excludeTags: ['hold'] });

    expect(report.approved).toBe(1);
    expect(report.failures).toEqual([]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).has(mappedName(replacing, 'a1'))).toBe(false);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).get(mappedName(replacing, 'a2'))).toBe(shaOfLibraryFile(mappedName(replacing, 'a2')));
  });

  it('--as-owner gives the owner origin only to a new page whose text the preview showed under its name', async () => {
    const head = 'Alpha fact text '.repeat(4);
    const previewed = snapshot([fact('a1', head, CREATED_A1)]);
    const preview = await run(previewed, { asOwner: true });
    const changed = snapshot([fact('a1', `${head}changed after the preview`, CREATED_A1)]);
    expect(mappedName(changed, 'a1')).toBe(mappedName(previewed, 'a1'));

    const report = await run(changed, { apply: true, asOwner: true, approve: true, shown: preview.sums });

    expect(report.written).toBe(1);
    expect(pageById('a1').frontmatter.origin).toBe('imported');
    expect(report.approved).toBe(0);
    expect(report.failures).toEqual([expect.objectContaining({ id: mappedName(changed, 'a1'), action: 'approve' })]);
  });
});

/** The sha256 of a library file's bytes: the sum an approval holds for that file. */
function shaOfLibraryFile(filename: string): string {
  return createHash('sha256').update(readFileSync(join(getWikiDir(libraryRoot()), filename))).digest('hex');
}

/** Imports the source and approves its pages, as the preview of the source shows them. */
async function approveAll(source: ReverieSnapshot): Promise<void> {
  const preview = await run(source);
  await run(source, { apply: true, approve: true, shown: preview.sums });
}

describe('omc memory import --from reverie: approvals through a replacement', () => {
  beforeEach(() => {
    process.env.OMC_WIKI_HISTORY = '1';
  });

  /** Fact a1 is replaced by x1: the source holds both, and a1 names x1 as the fact that replaces it. */
  function replacing(): ReverieSnapshot {
    return snapshot([a1To('x1'), x1()], [{ from: 'a1', to: 'x1' }]);
  }

  it('without --approve, the page replaced to keeps its approval for the bytes the replacement leaves', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    const replacedFile = pageById('a1').filename;
    const before = shaOfLibraryFile(target);
    const replacedBefore = shaOfLibraryFile(replacedFile);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).get(target)).toBe(before);

    const report = await run(replacing(), { apply: true });

    expect(supersedesOf('x1')).toEqual([replacedFile]);
    expect(shaOfLibraryFile(target)).not.toBe(before);
    expect(isGlobalApproved(target, shaOfLibraryFile(target))).toBe(true);
    // The replaced page is superseded and not served, whatever its approval; its approval is given to the bytes it has now, as the target's is.
    expect(lifecycleOf('a1')).toBe('superseded');
    expect(servablePage(pageById('a1'), Date.now())).toBe(false);
    expect(shaOfLibraryFile(replacedFile)).not.toBe(replacedBefore);
    expect(isGlobalApproved(replacedFile, shaOfLibraryFile(replacedFile))).toBe(true);
    expect(report.approvalsKept).toBe(2);
    expect(report.approved).toBe(0);
    expect(report.failures).toEqual([]);
  });

  it('with --approve, the page replaced to keeps its approval, and only the page approved as shown counts as approved', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    const source = snapshot([a1To('x1'), x1(), a2()], [{ from: 'a1', to: 'x1' }]);
    const preview = await run(source);

    const report = await run(source, { apply: true, approve: true, shown: preview.sums });

    expect(supersedesOf('x1')).toEqual([pageById('a1').filename]);
    expect(isGlobalApproved(target, shaOfLibraryFile(target))).toBe(true);
    expect(isGlobalApproved(pageById('a2').filename, shaOfLibraryFile(pageById('a2').filename))).toBe(true);
    expect(report.approved).toBe(1);
    expect(report.approvalsKept).toBe(2);
    expect(report.failures).toEqual([]);
  });

  it('undoing the replacement gives the approval back to the page it replaced to, for the bytes the undo leaves', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    await run(replacing(), { apply: true });
    const replaced = shaOfLibraryFile(target);

    const report = await run(snapshot([a1(), x1()]), { apply: true });

    expect(actionOf(report, 'a1')).toBe('restore');
    expect(supersedesOf('x1')).toEqual([]);
    expect(shaOfLibraryFile(target)).not.toBe(replaced);
    expect(isGlobalApproved(target, shaOfLibraryFile(target))).toBe(true);
    expect(isGlobalApproved(pageById('a1').filename, shaOfLibraryFile(pageById('a1').filename))).toBe(true);
    expect(report.approvalsKept).toBe(2);
    expect(report.failures).toEqual([]);
  });

  it('an approval revoked before the replacement does not come back', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    expect(revokeGlobalApproval(target)).toBe(true);

    const report = await run(replacing(), { apply: true });

    expect(supersedesOf('x1')).toEqual([pageById('a1').filename]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).has(target)).toBe(false);
    // Only the replaced page is given its approval back; the revoked target is not.
    expect(isGlobalApproved(pageById('a1').filename, shaOfLibraryFile(pageById('a1').filename))).toBe(true);
    expect(report.approvalsKept).toBe(1);
  });

  it('an approval revoked while the run writes does not come back with the replacement', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    const source = snapshot([a1To('x1'), x1(), a2()], [{ from: 'a1', to: 'x1' }]);

    const report = await run(source, {
      apply: true,
      // The page batch is written before the states are set, so the approval is revoked between the two.
      afterBatch: () => {
        revokeGlobalApproval(target);
      },
    });

    expect(supersedesOf('x1')).toEqual([pageById('a1').filename]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).has(target)).toBe(false);
    expect(report.approvalsKept).toBe(1);
    expect(report.failures).toEqual([]);
  });

  it('a page whose imported text this run changes gets no approval from the replacement', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    const revised = snapshot([a1To('x1'), x1('Target rule revised')], [{ from: 'a1', to: 'x1' }]);

    const report = await run(revised, { apply: true });

    expect(actionOf(report, 'x1')).toBe('update');
    expect(supersedesOf('x1')).toEqual([pageById('a1').filename]);
    expect(isGlobalApproved(target, shaOfLibraryFile(target))).toBe(false);
    expect(report.approvalsKept).toBe(1);
  });

  it('a page changed by hand after its approval gets no approval from the replacement', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    const path = join(getWikiDir(libraryRoot()), target);
    writeFileSync(path, readFileSync(path, 'utf8').replace('Target rule text', 'Hand edited rule'));

    const report = await run(replacing(), { apply: true });

    expect(isGlobalApproved(target, shaOfLibraryFile(target))).toBe(false);
    // Only a replaced page is given its approval; the changed target is not.
    expect(report.approvalsKept).toBe(1);
  });

  it('an approval revoked just before the move is not given back', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    // The run keeps the approvals of the replaced pages in one write, and the revoke lands just before that write.
    beforeLibraryApprovalsWrite = () => {
      revokeGlobalApproval(target);
    };
    const report = await run(replacing(), { apply: true }).finally(() => {
      beforeLibraryApprovalsWrite = null;
    });

    expect(supersedesOf('x1')).toEqual([pageById('a1').filename]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).has(target)).toBe(false);
    expect(isGlobalApproved(target, shaOfLibraryFile(target))).toBe(false);
    expect(report.approvalsKept).toBe(1);
    expect(report.failures).toEqual([]);
  });

  it('a move gives a new sha256 only to an approval that still holds the one it was read with', async () => {
    await approveAll(snapshot([a1(), x1()]));
    const target = pageById('x1').filename;
    const read = shaOfLibraryFile(target);
    const other = 'e'.repeat(64);
    approveGlobalEntries([{ entryId: target, sha256: other }]);

    expect(moveGlobalApprovals([{ entryId: target, fromSha256: read, sha256: 'f'.repeat(64) }])).toEqual([]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).get(target)).toBe(other);

    const moved = moveGlobalApprovals([{ entryId: target, fromSha256: other, sha256: 'f'.repeat(64) }]);
    expect(moved.map((approval) => approval.entryId)).toEqual([target]);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).get(target)).toBe('f'.repeat(64));
  });

  it('a user page that a replacement names keeps its approval when the replacement writes its back link', async () => {
    await writePage(libraryRoot(), userPage('own-rule.md', 'Own rule', 'Own rule text'));
    const ownPage = readPage(libraryRoot(), 'own-rule.md');
    if (ownPage === null) throw new Error('the user page was not written');
    const copyId = ownRowId(ownPage);
    approveGlobalEntries([{ entryId: 'own-rule.md', sha256: shaOfLibraryFile('own-rule.md') }]);
    await approveAll(snapshot([a1()]));
    // The export holds a copy of the user page. The replacement of a1 names that copy, so a1 is replaced by the user page.
    const source: ReverieSnapshot = {
      ...snapshot([a1To(copyId), fact(copyId, 'Own rule text', X1_CREATED)], [{ from: 'a1', to: copyId }]),
      exportRecords: new Map([[rowKey('fact', copyId), true]]),
    };

    const report = await run(source, { apply: true });

    expect(lifecycleOf('a1')).toBe('superseded');
    expect(readPage(libraryRoot(), 'own-rule.md')?.frontmatter.supersedes).toEqual([pageById('a1').filename]);
    expect(isGlobalApproved('own-rule.md', shaOfLibraryFile('own-rule.md'))).toBe(true);
    expect(isGlobalApproved(pageById('a1').filename, shaOfLibraryFile(pageById('a1').filename))).toBe(true);
    expect(report.approvalsKept).toBe(2);
    expect(report.failures).toEqual([]);
  });

  it('a damaged approval store is listed as a failure, and the pages are still written', async () => {
    await approveAll(snapshot([a1()]));
    writeFileSync(approvalStorePath(), '{ "schemaVersion": 1, "approvals": ');

    const report = await run(snapshot([a1(), x1()]), { apply: true });

    expect(report.written).toBe(1);
    expect(listPages(libraryRoot())).toHaveLength(2);
    expect(report.failures).toEqual([expect.objectContaining({ id: '-', action: 'approve' })]);
  });
});

describe('links of the database', () => {
  type Edge = ReverieSnapshot['edges'][number];

  function edge(srcId: string, dstId: string, edgeType: string, createdAt = CREATED_A1): Edge {
    return { srcId, dstId, edgeType, weight: null, createdAt };
  }

  /** Fact a1 and fact a2 with the given edges. */
  function linked(edges: Edge[]): ReverieSnapshot {
    return { ...snapshot([a1(), a2()]), edges };
  }

  /** The relations a page holds, found by the reverie id of the page. */
  function relationsOf(id: string) {
    return pageById(id).frontmatter.relations ?? [];
  }

  beforeEach(() => {
    process.env.OMC_WIKI_HISTORY = '1';
  });

  it('a link is a relation of its source page, with source reverie and no quote, and the text of the page is still the imported text', async () => {
    const source = linked([edge('a1', 'a2', 'supports')]);

    const report = await run(source, { apply: true, verify: true });

    expect(relationsOf('a1')).toEqual([{ rel: 'SUPPORTS', to: pageById('a2').filename, source: 'reverie', evidence: '' }]);
    expect(relationsOf('a2')).toEqual([]);
    expect(changedByHand(pageById('a1'))).toBe(false);
    expect(report.verifyDiffs).toEqual([]);
    expect(report.links).toEqual({
      source: 1,
      linked: 1,
      created: 1,
      removed: 0,
      notLinked: { missingEnd: 0, selfLink: 0, unknownKind: 0, notSynced: 0, duplicate: 0, failed: 0 },
    });
    await expectRepeatChangesNothing(source);
  });

  it('a loop of links keeps both links, and a link from an entry to itself is not written', async () => {
    const source = linked([edge('a1', 'a2', 'supports'), edge('a2', 'a1', 'supports'), edge('a2', 'a2', 'supports')]);

    const report = await run(source, { apply: true });

    expect(relationsOf('a1')).toEqual([expect.objectContaining({ rel: 'SUPPORTS', to: pageById('a2').filename })]);
    expect(relationsOf('a2')).toEqual([expect.objectContaining({ rel: 'SUPPORTS', to: pageById('a1').filename })]);
    expect(report.links).toMatchObject({ source: 3, linked: 2, notLinked: { selfLink: 1 } });
  });

  it('a link to a row the database does not hold is written nowhere and is counted as a missing end', async () => {
    const source = linked([edge('a1', 'ghost', 'supports')]);

    const report = await run(source, { apply: true });

    expect(relationsOf('a1')).toEqual([]);
    expect(report.failures).toEqual([]);
    expect(report.links).toMatchObject({ source: 1, linked: 0, notLinked: { missingEnd: 1 } });
  });

  it('a second import writes no second link', async () => {
    const source = linked([edge('a1', 'a2', 'supports')]);
    await run(source, { apply: true });

    const again = await run(source, { apply: true });

    expect(relationsOf('a1')).toHaveLength(1);
    expect(again.links).toMatchObject({ source: 1, linked: 1, created: 0, removed: 0 });
    expect(again.written).toBe(0);
  });

  it('a link the database no longer holds is removed, and a link made in OMC on another page is kept', async () => {
    await run(linked([edge('a1', 'a2', 'supports')]), { apply: true });
    // The link is made by hand on a2, and the link of the database on a1 is gone.
    linkPage(libraryRoot(), {
      page: pageById('a2').filename,
      rel: 'contradicts',
      to: pageById('a1').filename,
      evidence: 'Beta fact text',
    });

    const report = await run(linked([]), { apply: true });

    expect(relationsOf('a1')).toEqual([]);
    expect(relationsOf('a2')).toEqual([
      expect.objectContaining({ rel: 'CONTRADICTS', source: 'memory_entry', evidence: 'Beta fact text' }),
    ]);
    expect(report.links).toMatchObject({ source: 0, removed: 1 });
  });

  it('a link made in OMC leaves the page imported: the next import updates its text and keeps the link', async () => {
    await run(linked([]), { apply: true });
    const updated = pageById('a1').frontmatter.updated;
    linkPage(libraryRoot(), {
      page: pageById('a1').filename,
      rel: 'supports',
      to: pageById('a2').filename,
      evidence: 'Alpha fact text',
    });
    expect(pageById('a1').frontmatter.updated).toBe(updated);
    expect(changedByHand(pageById('a1'))).toBe(false);

    const revised: ReverieSnapshot = { ...snapshot([fact('a1', 'Alpha fact revised', CREATED_A1), a2()]), edges: [] };
    const report = await run(revised, { apply: true, verify: true });

    expect(actionOf(report, 'a1')).toBe('update');
    expect(pageById('a1').content).toContain('Alpha fact revised');
    expect(relationsOf('a1')).toEqual([
      expect.objectContaining({ rel: 'SUPPORTS', source: 'memory_entry', evidence: 'Alpha fact text' }),
    ]);
    expect(report.verifyDiffs).toEqual([]);
  });

  it('an entry that left the database loses its links from the database, and keeps the links made in OMC', async () => {
    await run(linked([edge('a2', 'a1', 'supports')]), { apply: true });
    linkPage(libraryRoot(), {
      page: pageById('a2').filename,
      rel: 'contradicts',
      to: pageById('a1').filename,
      evidence: 'Beta fact text',
    });
    expect(relationsOf('a2')).toHaveLength(2);

    const report = await run(snapshot([a1()]), { apply: true });

    expect(actionOf(report, 'a2')).toBe('withdraw');
    expect(relationsOf('a2')).toEqual([
      expect.objectContaining({ rel: 'CONTRADICTS', source: 'memory_entry', evidence: 'Beta fact text' }),
    ]);
    expect(report.links).toMatchObject({ linked: 0, removed: 1 });
  });

  it('a name outside the link rules is refused when linked by hand, and the import does not link it', async () => {
    const report = await run(linked([edge('a1', 'a2', 'RELATED_TO')]), { apply: true });

    expect(report.links).toMatchObject({ linked: 0, notLinked: { unknownKind: 1 } });
    expect(relationsOf('a1')).toEqual([]);
    expect(() => linkPage(libraryRoot(), {
      page: pageById('a1').filename,
      rel: 'RELATED_TO',
      to: pageById('a2').filename,
      evidence: 'Alpha fact text',
    })).toThrow('relation name not allowed: RELATED_TO');
    expect(relationsOf('a1')).toEqual([]);
  });

  it('a kind that is not a relation name is not linked: it stays in imported_from.edges and is counted', async () => {
    const source = linked([edge('a1', 'a2', 'is part of'), edge('a1', 'a2', 'RELATED_TO')]);

    const report = await run(source, { apply: true });

    expect(relationsOf('a1')).toEqual([]);
    expect(JSON.stringify(pageById('a1').frontmatter.imported_from?.edges)).toContain('is part of');
    expect(report.links).toMatchObject({ source: 2, linked: 0, notLinked: { unknownKind: 2 } });
  });

  it('the report counts every link of the database once: linked, or the reason it is not', async () => {
    const source: ReverieSnapshot = {
      ...snapshot([a1(), a2()]),
      edges: [
        edge('a1', 'a2', 'supports'),
        edge('a1', 'a2', 'supports', CREATED_A2),
        edge('a2', 'a2', 'supports'),
        edge('a1', 'ghost', 'supports'),
        edge('a1', 'a2', 'is part of'),
      ],
      legacyLinks: [{ factId: 'a1', episodeId: 'ep1', linkType: 'evidence' }],
    };

    const report = await run(source, { apply: true });

    expect(report.links).toEqual({
      source: 6,
      linked: 1,
      created: 1,
      removed: 0,
      notLinked: { missingEnd: 2, selfLink: 1, unknownKind: 1, notSynced: 0, duplicate: 1, failed: 0 },
    });
    const { linked: holds, notLinked } = report.links;
    expect(holds + Object.values(notLinked).reduce((sum, count) => sum + count, 0)).toBe(report.links.source);
  });

  it('a link whose end was changed by hand is not written, and is counted as not in sync', async () => {
    await run(linked([]), { apply: true });
    const path = join(getWikiDir(libraryRoot()), pageById('a2').filename);
    writeFileSync(path, `${readFileSync(path, 'utf-8')}\nEdited by hand.\n`);

    const report = await run(linked([edge('a1', 'a2', 'supports')]), { apply: true });

    expect(relationsOf('a1')).toEqual([]);
    expect(report.links).toMatchObject({ linked: 0, notLinked: { notSynced: 1 } });
  });

  it('an update of the text keeps the links of the page', async () => {
    const source = linked([edge('a1', 'a2', 'supports')]);
    await run(source, { apply: true });
    const revised: ReverieSnapshot = { ...snapshot([fact('a1', 'Alpha fact revised', CREATED_A1), a2()]), edges: source.edges };

    const report = await run(revised, { apply: true, verify: true });

    expect(actionOf(report, 'a1')).toBe('update');
    expect(relationsOf('a1')).toHaveLength(1);
    expect(report.verifyDiffs).toEqual([]);
  });

  /** Fact a1 with an edge to a2, which the database does not hold yet: the edge is in a1's source from the start. */
  function sourceWithoutTarget(): ReverieSnapshot {
    return { ...snapshot([a1()]), edges: [edge('a1', 'a2', 'supports')] };
  }

  it('an edge added and then removed between approved pages keeps their approval, without --approve', async () => {
    await approveAll(linked([]));
    const file = pageById('a1').filename;

    const added = await run(linked([edge('a1', 'a2', 'supports')]), { apply: true });

    expect(added.written).toBe(1);
    expect(relationsOf('a1')).toHaveLength(1);
    expect(isGlobalApproved(file, shaOfLibraryFile(file))).toBe(true);
    expect(added.approved).toBe(0);
    expect(added.approvalsKept).toBe(1);

    const removed = await run(linked([]), { apply: true });

    expect(removed.written).toBe(1);
    expect(relationsOf('a1')).toEqual([]);
    expect(isGlobalApproved(file, shaOfLibraryFile(file))).toBe(true);
    expect(removed.approved).toBe(0);
    expect(removed.approvalsKept).toBe(1);
    expect(removed.failures).toEqual([]);
  });

  it('a link added by a repeat import keeps the approval of an approved page, given to the bytes the link leaves', async () => {
    await approveAll(sourceWithoutTarget());
    const file = pageById('a1').filename;
    const approvedBefore = shaOfLibraryFile(file);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).get(file)).toBe(approvedBefore);

    const report = await run(linked([edge('a1', 'a2', 'supports')]), { apply: true });

    expect(relationsOf('a1')).toEqual([expect.objectContaining({ rel: 'SUPPORTS', to: pageById('a2').filename })]);
    expect(shaOfLibraryFile(file)).not.toBe(approvedBefore);
    expect(isGlobalApproved(file, shaOfLibraryFile(file))).toBe(true);
    expect(report.approved).toBe(0);
    expect(report.approvalsKept).toBe(1);
    expect(report.failures).toEqual([]);
  });

  it('a link removed by a repeat import keeps the approval of an approved page, given to the bytes the removal leaves', async () => {
    await approveAll(linked([edge('a1', 'a2', 'supports')]));
    const file = pageById('a1').filename;
    const approvedBefore = shaOfLibraryFile(file);
    expect(relationsOf('a1')).toHaveLength(1);

    // The target leaves the database, and the edge stays in it, so a1 does not change in reverie.
    const report = await run(sourceWithoutTarget(), { apply: true });

    expect(relationsOf('a1')).toEqual([]);
    expect(report.links).toMatchObject({ removed: 1 });
    expect(shaOfLibraryFile(file)).not.toBe(approvedBefore);
    expect(isGlobalApproved(file, shaOfLibraryFile(file))).toBe(true);
    expect(report.approved).toBe(0);
    // The entry a2 leaves the database with the link: its page is withdrawn, and its approval is kept as well.
    expect(report.approvalsKept).toBe(2);
    expect(report.failures).toEqual([]);
  });

  it('a link added by a repeat import gives no approval to a page that was not approved', async () => {
    await run(sourceWithoutTarget(), { apply: true });

    const report = await run(linked([edge('a1', 'a2', 'supports')]), { apply: true });

    expect(relationsOf('a1')).toHaveLength(1);
    expect(approvedHashesUnder(GLOBAL_STORAGE_KEY).size).toBe(0);
    expect(report.approved).toBe(0);
  });

  it('a page whose text was changed by hand after its approval gets no approval from a link', async () => {
    await approveAll(sourceWithoutTarget());
    const file = pageById('a1').filename;
    const approvedBefore = shaOfLibraryFile(file);
    const path = join(getWikiDir(libraryRoot()), file);
    writeFileSync(path, readFileSync(path, 'utf8').replace('Alpha fact text', 'Hand edited text'));
    const edited = shaOfLibraryFile(file);
    expect(edited).not.toBe(approvedBefore);

    const report = await run(linked([edge('a1', 'a2', 'supports')]), { apply: true });

    expect(actionOf(report, 'a1')).toBe('changed-by-hand');
    expect(relationsOf('a1')).toEqual([]);
    expect(shaOfLibraryFile(file)).toBe(edited);
    expect(isGlobalApproved(file, shaOfLibraryFile(file))).toBe(false);
    expect(report.approved).toBe(0);
  });
});
