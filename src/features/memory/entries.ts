/**
 * Memory entries: wiki pages with an owner decision date and optional origin, evidence and subject.
 *
 * An entry is a wiki page in the wiki directory of its project, placed by resolveMemoryLocation. Inside a git
 * repository that is the shared root of the repository, so a linked worktree writes to the main repository. Outside
 * git it is <project>/.omc, never a directory shared by every project. The global library is a wiki of its own (GlobalWiki in
 * storage.ts, from globalWikiOf in global.ts) and takes the same calls, under the same lock and with the same history.
 *
 * Every write holds the wiki lock. A replacement under another title is one lifecycle operation (runWikiLifecycle): both pages
 * change under that lock, each version stays in the history, and undo reverts both. A replacement under the same title is one
 * edit of the page, with the same checks, and its old version stays in the history. Reads take the same lock, so they never
 * see a page half written. The lock does not make a replacement atomic: when a run stops between its two writes, the
 * old and the new entry are both active until the same request is repeated, which finishes the replacement.
 */

import { existsSync, readdirSync, readFileSync } from 'fs';
import { basename, join } from 'path';
import { assertNotBlacklistedInWiki } from '../../lib/memory-guard/blacklist.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { historyEnabled, sha256Hex } from '../../hooks/wiki/history.js';
import {
  assertNoMovedNoteSource,
  checkDecidedAt,
  localDay,
  movedNoteOf,
  movedNoteSource,
  NOTE_SOURCE_PREFIX,
  runWikiLifecycle,
} from '../../hooks/wiki/lifecycle.js';
import {
  appendLogUnsafe,
  getWikiDir,
  hasUnknownLifecycle,
  isPageFilename,
  pageFileExists,
  parseFrontmatter,
  resolvePageFilename,
  titleToSlug,
  updateIndexUnsafe,
  withWikiLock,
  writePageUnsafe,
  type WikiRoot,
} from '../../hooks/wiki/storage.js';
import {
  WIKI_SCHEMA_VERSION,
  type WikiCategory,
  type WikiLifecycle,
  type WikiOrigin,
  type WikiPage,
  type WikiPageFrontmatter,
} from '../../hooks/wiki/types.js';

const REPLACE_REASON = 'replaced by a newer decision';
const NOTE_HASH_MARK = '#sha256:';
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A note of the Claude Code memory that an entry replaced: its file path and the sha256 of its text when it was replaced. */
export interface ReplacedNote {
  path: string;
  sha256: string;
}

/** The entry changed since the caller read it, or another entry already replaced the note. Nothing was written. */
export class EntryChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EntryChangedError';
  }
}

export interface EntryInput {
  title: string;
  body: string;
  category?: WikiCategory;
  tags?: string[];
  origin?: WikiOrigin;
  /** Short quote or link the entry rests on */
  evidence?: string;
  /** Files, issue numbers or components the entry is about; matched exactly */
  about?: string[];
  /** Other titles the entry is known by. Left out on a replacement: the entry keeps its own. */
  aliases?: string[];
  /** Sources the entry rests on. Left out on a replacement: the entry keeps its own. A note it replaced stays listed either way. */
  sources?: string[];
  /** How sure the entry is: medium for a new entry when omitted. Left out on a replacement: the entry keeps its own. */
  confidence?: WikiPageFrontmatter['confidence'];
  /** Day the decision takes effect, YYYY-MM-DD; today (local time) when omitted */
  decidedOn?: string;
  /** The note of the Claude Code memory this entry replaces; only createEntry takes it */
  replacesNote?: ReplacedNote;
  /** The note of the project memory this entry was moved from. Left out on a replacement: the entry keeps its own. */
  movedFromNote?: string;
}

export interface EntryRef {
  /** File name of the entry inside the wiki directory */
  id: string;
  /** Absolute path of the entry file */
  path: string;
}

export interface EntryRecord {
  id: string;
  path: string;
  title: string;
  /** Markdown after the frontmatter, as stored */
  content: string;
  category: WikiCategory;
  tags: string[];
  /** Other titles the entry is known by */
  aliases: string[];
  /** Sources the entry rests on, as stored */
  sources: string[];
  /** How sure the entry is */
  confidence: WikiPageFrontmatter['confidence'];
  origin: WikiOrigin | undefined;
  evidence: string | undefined;
  about: string[];
  created: string;
  /** Day from which the decision holds, YYYY-MM-DD */
  validFrom: string | undefined;
  /** Day the decision stopped holding, YYYY-MM-DD; the day the replacement took effect */
  validUntil: string | undefined;
  lifecycle: WikiLifecycle;
  /** Ids of the entries this one replaced */
  supersedes: string[];
  /** Id of the entry that replaced this one */
  supersededBy: string | undefined;
  /** Revision of the page as read: a replacement names it */
  revision: number;
  /** sha256 of the page file as read: a replacement names it, so a change made by hand is not overwritten */
  sha256: string;
  /** The note of the Claude Code memory this entry replaced, when it replaced one */
  replacedNote: ReplacedNote | undefined;
  /** The note of the project memory this entry was moved from, when it was */
  movedFromNote: string | undefined;
  /** The text the recall hook shows for this page, when the page has one */
  recallSummary: string | undefined;
}

/** What the entry must still look like when it is replaced: the revision and the file bytes the caller read. */
export interface ReplaceOptions {
  expectedRevision: number;
  expectedSha256: string;
  requestId: string;
}

/**
 * Create an entry. Refuses when the project cannot be placed or when an entry with the same title exists under any
 * file name it has been saved under.
 */
export function createEntry(project: WikiRoot, input: EntryInput): EntryRef {
  const root = wikiRootOf(project);
  requireTitle(input.title);
  assertNoMovedNoteSource(input.sources);
  assertNotBlacklistedInWiki(root, entryTexts(input));
  const decidedOn = decisionDay(input.decidedOn);
  return withWikiLock(root, () => {
    const now = nowIso();
    const wikiDir = getWikiDir(root);
    const page = newPage(input, decidedOn, now, []);
    // The note check comes first: a note replaced by another entry is a lost race, also when the title is taken too.
    if (input.replacesNote) requireNoteUnreplaced(wikiDir, input.replacesNote);
    const taken = [resolvePageFilename(root, input.title), page.filename].find(name => pageFileExists(root, name));
    if (taken !== undefined) throw new Error(`an entry already exists: ${taken}`);
    writePageUnsafe(root, page, { op: 'create' });
    updateIndexUnsafe(root);
    appendLogUnsafe(root, {
      timestamp: now,
      operation: 'add',
      pagesAffected: [page.filename],
      summary: `Created entry "${input.title}"`,
    });
    return { id: page.filename, path: join(getWikiDir(root), page.filename) };
  });
}

/** Read one entry. Null when there is no such entry or its frontmatter does not parse. */
export function readEntry(project: WikiRoot, id: string): EntryRecord | null {
  const root = wikiRootOf(project);
  const wikiDir = getWikiDir(root);
  return readUnderLock(root, null, () => {
    const stored = readPageFile(wikiDir, id);
    return stored ? toRecord(wikiDir, stored) : null;
  });
}

/** Every readable wiki page of the project, sorted by id. Superseded entries are included; check lifecycle. */
export function listEntries(project: WikiRoot): EntryRecord[] {
  const root = wikiRootOf(project);
  const wikiDir = getWikiDir(root);
  return readUnderLock<EntryRecord[]>(root, [], () => readdirSync(wikiDir)
    .filter(isEntryId)
    .sort()
    .flatMap(id => {
      const stored = readPageFile(wikiDir, id);
      return stored ? [toRecord(wikiDir, stored)] : [];
    }));
}

/**
 * Replace an active entry with a new one. The old entry gets lifecycle superseded, valid_until set to the decision day;
 * the new entry gets valid_from set to the decision day. The request must name the revision and file hash it read: an
 * entry changed since then is refused, and nothing is written. Repeating the same request id completes an interrupted
 * replacement; the decision day is part of the request, so a repeat on a later day names the same day. Needs the wiki
 * history (OMC_MEMORY=1 turns it on), so the replacement can be undone. A revision or file hash that changed since the caller
 * read it, or an entry that another replacement already superseded or withdrew, throws EntryChangedError under the lock, and
 * nothing is written.
 *
 * A new title that resolves to the file of the old entry (the same title) is not a second entry: the file gets a new version
 * instead (replaceInPlace). Its id and title stay, and the old version stays in the history. Nothing is superseded, so a
 * repeat of the same request after it returns the receipt the first one stored.
 */
export function replaceEntry(
  project: WikiRoot,
  oldId: string,
  input: EntryInput & { decidedOn: string },
  options: ReplaceOptions,
): EntryRef {
  const root = wikiRootOf(project);
  requireTitle(input.title);
  assertNotBlacklistedInWiki(root, entryTexts(input));
  if (resolvePageFilename(root, input.title) === oldId) return replaceInPlace(root, oldId, input, options);
  let receipt: ReturnType<typeof runWikiLifecycle>;
  try {
    receipt = runWikiLifecycle(root, {
      action: 'correct',
      page: oldId,
      title: input.title,
      content: input.body,
      tags: input.tags,
      category: input.category,
      aliases: input.aliases,
      sources: input.sources,
      confidence: input.confidence,
      origin: input.origin ?? null,
      evidence: input.evidence ?? null,
      about: (input.about ?? []).filter(item => item !== ''),
      decidedAt: checkDecidedAt(input.decidedOn),
      expectedRevision: options.expectedRevision,
      expectedSha256: options.expectedSha256,
      movedFromNote: input.movedFromNote,
      requestId: options.requestId,
      reason: REPLACE_REASON,
    });
  } catch (error) {
    throw changedOrRethrow(error);
  }
  const created = receipt.effects.find(effect => effect.kind === 'create');
  if (created?.kind !== 'create') throw new Error(`the replacement of ${oldId} wrote no entry`);
  return { id: created.filename, path: join(getWikiDir(root), created.filename) };
}

/**
 * A new version of an active entry under its own title: the same file, so the id and the title stay. It is one lifecycle edit,
 * which checks the revision and the file hash the caller read and keeps the old version in the history, so undo writes it back.
 * Origin and evidence that the input leaves out are cleared, as a correct clears them; tags, category, aliases and sources that
 * it leaves out are kept. Under OMC_MEMORY=1 the recall approval goes too: the new text has to be shown and approved again.
 */
function replaceInPlace(
  root: WikiRoot,
  oldId: string,
  input: EntryInput & { decidedOn: string },
  options: ReplaceOptions,
): EntryRef {
  if (!historyEnabled()) throw new Error('wiki lifecycle needs OMC_WIKI_HISTORY=1');
  // One lifecycle edit: its receipt lets undo write the previous version back, with its sources, tags and recall approval.
  try {
    runWikiLifecycle(root, {
      action: 'edit',
      page: oldId,
      title: input.title,
      content: input.body,
      tags: input.tags,
      category: input.category,
      aliases: input.aliases,
      sources: input.sources,
      confidence: input.confidence,
      about: (input.about ?? []).filter(item => item !== ''),
      origin: input.origin ?? null,
      evidence: input.evidence ?? null,
      movedFromNote: input.movedFromNote,
      decidedAt: checkDecidedAt(input.decidedOn),
      expectedRevision: options.expectedRevision,
      expectedSha256: options.expectedSha256,
      requestId: options.requestId,
      reason: REPLACE_REASON,
    });
  } catch (error) {
    throw changedOrRethrow(error);
  }
  return { id: oldId, path: join(getWikiDir(root), oldId) };
}

// ============================================================================
// Placement and reads
// ============================================================================

/**
 * The wiki root of a directory, where its entries are kept: the project root of the directory. Refuses a directory that cannot
 * identify one project. The global library is a wiki root already.
 */
function wikiRootOf(project: WikiRoot): WikiRoot {
  if (typeof project !== 'string') return project;
  if (project.trim() === '') throw new Error('memory entries need a project directory, not an empty path');
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new Error(location.reason);
  return location.projectRoot;
}

/** Read under the wiki lock. A wiki directory that does not exist has no entries, so it is not created. */
function readUnderLock<T>(root: WikiRoot, empty: T, fn: () => T): T {
  if (!existsSync(getWikiDir(root))) return empty;
  return withWikiLock(root, fn);
}

/** The text a write puts on disk, for the memory guard. */
function entryTexts(input: EntryInput): string[] {
  return [
    input.title, input.body, input.evidence ?? '', input.movedFromNote ?? '', ...(input.about ?? []), ...(input.tags ?? []),
    ...(input.aliases ?? []), ...(input.sources ?? []),
  ];
}

/** A file name inside the wiki directory: a page file, with no path part. */
function isEntryId(id: string): boolean {
  return isPageFilename(id) && basename(id) === id && !id.includes('\\');
}

interface StoredPage {
  page: WikiPage;
  /** sha256 of the file bytes */
  sha256: string;
}

function readPageFile(wikiDir: string, id: string): StoredPage | null {
  if (!isEntryId(id)) return null;
  const path = join(wikiDir, id);
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  const parsed = parseFrontmatter(bytes.toString('utf-8'));
  if (!parsed) return null;
  const page: WikiPage = { filename: id, frontmatter: parsed.frontmatter, content: parsed.content };
  // A lifecycle value this version does not know is not read as active, so such a page is not listed or replaced.
  if (hasUnknownLifecycle(page)) return null;
  return { page, sha256: sha256Hex(bytes) };
}

/** A blank title would make an empty heading and a page file with no name of its own. */
function requireTitle(title: string): void {
  if (title.trim() === '') throw new Error('an entry needs a title');
}

/** The sources line of an entry that replaced a note of the Claude Code memory. */
function noteSource(note: ReplacedNote): string {
  return `${NOTE_SOURCE_PREFIX}${note.path}${NOTE_HASH_MARK}${note.sha256}`;
}

/** The note an entry replaced, read from its sources; undefined when the entry replaced no note. */
function replacedNoteOf(sources: string[]): ReplacedNote | undefined {
  for (const source of sources) {
    if (!source.startsWith(NOTE_SOURCE_PREFIX)) continue;
    const mark = source.lastIndexOf(NOTE_HASH_MARK);
    if (mark < NOTE_SOURCE_PREFIX.length) continue;
    const path = source.slice(NOTE_SOURCE_PREFIX.length, mark);
    const sha256 = source.slice(mark + NOTE_HASH_MARK.length);
    if (path !== '' && SHA256_HEX.test(sha256)) return { path, sha256 };
  }
  return undefined;
}

/** Refuses when an active entry already replaced this note with this text: a second entry would replace it again. */
function requireNoteUnreplaced(wikiDir: string, note: ReplacedNote): void {
  const replaced = readdirSync(wikiDir).filter(isEntryId).some(id => {
    const stored = readPageFile(wikiDir, id);
    if (!stored) return false;
    const record = toRecord(wikiDir, stored);
    const replacedNote = record.replacedNote;
    return record.lifecycle === 'active' && replacedNote !== undefined && replacedNote.path === note.path && replacedNote.sha256 === note.sha256;
  });
  if (replaced) throw new EntryChangedError(`note already replaced: ${note.path}`);
}

/**
 * Messages of a replacement that found the entry changed under the lock: a revision or hash that moved, or a page that another
 * replacement already superseded or withdrew (lifecycle.ts, requireActive).
 */
const CHANGED_UNDER_LOCK = /^(revision|hash)_mismatch:|\bis (superseded|withdrawn), not active$/;

/** The error of a replacement that found the entry changed, as EntryChangedError; any other error is passed on. */
function changedOrRethrow(error: unknown): unknown {
  if (error instanceof Error && CHANGED_UNDER_LOCK.test(error.message)) return new EntryChangedError(error.message);
  return error;
}

function newPage(input: EntryInput, decidedOn: string, now: string, supersedes: string[]): WikiPage {
  const about = (input.about ?? []).filter(item => item !== '');
  return {
    filename: titleToSlug(input.title),
    frontmatter: {
      title: input.title,
      tags: input.tags ?? [],
      created: now,
      updated: now,
      sources: [
        ...(input.sources ?? []),
        ...(input.replacesNote ? [noteSource(input.replacesNote)] : []),
        ...(input.movedFromNote === undefined ? [] : [movedNoteSource(input.movedFromNote)]),
      ],
      links: [],
      category: input.category ?? 'decision',
      confidence: input.confidence ?? 'medium',
      schemaVersion: WIKI_SCHEMA_VERSION,
      valid_from: decidedOn,
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}),
      ...(about.length > 0 ? { about } : {}),
      ...(input.aliases && input.aliases.length > 0 ? { aliases: input.aliases } : {}),
      ...(supersedes.length > 0 ? { supersedes } : {}),
    },
    content: `\n# ${input.title}\n\n${input.body}\n`,
  };
}

function toRecord(wikiDir: string, stored: StoredPage): EntryRecord {
  const fm = stored.page.frontmatter;
  return {
    id: stored.page.filename,
    path: join(wikiDir, stored.page.filename),
    title: fm.title,
    content: stored.page.content,
    category: fm.category,
    tags: fm.tags,
    aliases: fm.aliases ?? [],
    sources: fm.sources,
    confidence: fm.confidence,
    origin: fm.origin,
    evidence: fm.evidence,
    about: fm.about ?? [],
    created: fm.created,
    validFrom: fm.valid_from,
    validUntil: fm.valid_until,
    lifecycle: fm.lifecycle ?? 'active',
    supersedes: fm.supersedes ?? [],
    supersededBy: fm.superseded_by,
    revision: fm.revision ?? 1,
    sha256: stored.sha256,
    replacedNote: replacedNoteOf(fm.sources),
    movedFromNote: movedNoteOf(fm.sources),
    recallSummary: fm.recall_summary,
  };
}

// ============================================================================
// Days
// ============================================================================

/** The decision day: the given one, checked to be a real day not later than today, or today in local time. */
function decisionDay(value: string | undefined): string {
  return value === undefined ? localDay(new Date()) : checkDecidedAt(value);
}

function nowIso(): string {
  return new Date().toISOString();
}
