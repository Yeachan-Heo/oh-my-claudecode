/**
 * Memory entries: wiki pages with an owner decision date and optional origin, evidence and subject.
 *
 * An entry is a wiki page in the wiki directory of its project, placed by resolveMemoryLocation. Inside a git
 * repository that is the shared root of the repository, so a linked worktree writes to the main repository. Outside
 * git it is <project>/.omc, never a directory shared by every project.
 *
 * Every write holds the wiki lock, and a replacement is one lifecycle operation (runWikiLifecycle): both pages change
 * under that lock, each version stays in the history, and undo reverts both. Reads take the same lock, so they never
 * see a page half written. The lock does not make a replacement atomic: when a run stops between its two writes, the
 * old and the new entry are both active until the same request is repeated, which finishes the replacement.
 */

import { existsSync, readdirSync, readFileSync } from 'fs';
import { basename, join } from 'path';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { sha256Hex } from '../../hooks/wiki/history.js';
import { checkDecidedAt, localDay, runWikiLifecycle } from '../../hooks/wiki/lifecycle.js';
import {
  appendLogUnsafe,
  getWikiDir,
  isPageFilename,
  pageFileExists,
  parseFrontmatter,
  resolvePageFilename,
  titleToSlug,
  updateIndexUnsafe,
  withWikiLock,
  writePageUnsafe,
} from '../../hooks/wiki/storage.js';
import {
  WIKI_SCHEMA_VERSION,
  type WikiCategory,
  type WikiLifecycle,
  type WikiOrigin,
  type WikiPage,
} from '../../hooks/wiki/types.js';

const REPLACE_REASON = 'replaced by a newer decision';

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
  /** Day the decision takes effect, YYYY-MM-DD; today (local time) when omitted */
  decidedOn?: string;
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
export function createEntry(project: string, input: EntryInput): EntryRef {
  const root = projectRootOf(project);
  requireTitle(input.title);
  assertNotBlacklisted(root, entryTexts(input));
  const decidedOn = decisionDay(input.decidedOn);
  return withWikiLock(root, () => {
    const now = nowIso();
    const page = newPage(input, decidedOn, now, []);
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
export function readEntry(project: string, id: string): EntryRecord | null {
  const root = projectRootOf(project);
  const wikiDir = getWikiDir(root);
  return readUnderLock(root, null, () => {
    const stored = readPageFile(wikiDir, id);
    return stored ? toRecord(wikiDir, stored) : null;
  });
}

/** Every readable wiki page of the project, sorted by id. Superseded entries are included; check lifecycle. */
export function listEntries(project: string): EntryRecord[] {
  const root = projectRootOf(project);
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
 * history (OMC_MEMORY=1 turns it on), so the replacement can be undone.
 */
export function replaceEntry(
  project: string,
  oldId: string,
  input: EntryInput & { decidedOn: string },
  options: ReplaceOptions,
): EntryRef {
  const root = projectRootOf(project);
  requireTitle(input.title);
  assertNotBlacklisted(root, entryTexts(input));
  const receipt = runWikiLifecycle(root, {
    action: 'correct',
    page: oldId,
    title: input.title,
    content: input.body,
    tags: input.tags ?? [],
    category: input.category ?? 'decision',
    origin: input.origin ?? null,
    evidence: input.evidence ?? null,
    about: (input.about ?? []).filter(item => item !== ''),
    decidedAt: checkDecidedAt(input.decidedOn),
    expectedRevision: options.expectedRevision,
    expectedSha256: options.expectedSha256,
    requestId: options.requestId,
    reason: REPLACE_REASON,
  });
  const created = receipt.effects.find(effect => effect.kind === 'create');
  if (created?.kind !== 'create') throw new Error(`the replacement of ${oldId} wrote no entry`);
  return { id: created.filename, path: join(getWikiDir(root), created.filename) };
}

// ============================================================================
// Placement and reads
// ============================================================================

/** The project root of a directory, where its entries are kept. Refuses a directory that cannot identify one project. */
function projectRootOf(project: string): string {
  if (project.trim() === '') throw new Error('memory entries need a project directory, not an empty path');
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new Error(location.reason);
  return location.projectRoot;
}

/** Read under the wiki lock. A wiki directory that does not exist has no entries, so it is not created. */
function readUnderLock<T>(root: string, empty: T, fn: () => T): T {
  if (!existsSync(getWikiDir(root))) return empty;
  return withWikiLock(root, fn);
}

/** The text a write puts on disk, for the memory guard. */
function entryTexts(input: EntryInput): string[] {
  return [input.title, input.body, input.evidence ?? '', ...(input.about ?? []), ...(input.tags ?? [])];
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
  return { page: { filename: id, frontmatter: parsed.frontmatter, content: parsed.content }, sha256: sha256Hex(bytes) };
}

/** A blank title would make an empty heading and a page file with no name of its own. */
function requireTitle(title: string): void {
  if (title.trim() === '') throw new Error('an entry needs a title');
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
      sources: [],
      links: [],
      category: input.category ?? 'decision',
      confidence: 'medium',
      schemaVersion: WIKI_SCHEMA_VERSION,
      valid_from: decidedOn,
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}),
      ...(about.length > 0 ? { about } : {}),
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
