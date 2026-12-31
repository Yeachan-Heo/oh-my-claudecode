/**
 * Memory entries: wiki pages with an owner decision date and optional origin, evidence and subject.
 *
 * An entry is a wiki page in the project's wiki directory. Inside a git repository that is the shared
 * root of the repository, so a linked worktree writes to the main repository. Outside git it is
 * <project>/.omc, never a directory shared by every project.
 *
 * A replacement changes two pages: the new entry and the end date of the old one. Both final texts go into a
 * journal file first. Every operation holds the wiki lock and finishes a leftover journal before it reads or
 * writes, so an interrupted replacement is either not started or completed for every reader.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { basename, join, parse, resolve } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { blacklistRootOf } from '../../lib/memory-guard/blacklist.js';
import { getGitTopLevel, getOmcRoot, projectOmcRoot } from '../../lib/worktree-paths.js';
import { isPageFilename, parseFrontmatter, serializePage, titleToSlug } from '../../hooks/wiki/storage.js';
import {
  WIKI_SCHEMA_VERSION,
  type WikiCategory,
  type WikiLifecycle,
  type WikiOrigin,
  type WikiPage,
} from '../../hooks/wiki/types.js';

const WIKI_DIR = 'wiki';
const WIKI_LOCK_FILE = '.wiki-lock';
const JOURNAL_FILE = '.entry-replace.json';
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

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
}

interface JournalPage {
  filename: string;
  content: string;
}

/**
 * Create an entry. Refuses when the project cannot be placed or when an entry with the same slug exists.
 */
export function createEntry(project: string, input: EntryInput): EntryRef {
  const wikiDir = entryWikiDir(project);
  return withEntryLock(wikiDir, () => {
    const page = newPage(input, decisionDay(input.decidedOn), nowIso(), []);
    if (existsSync(join(wikiDir, page.filename))) {
      throw new Error(`an entry already exists: ${page.filename}`);
    }
    atomicWriteFileSync(join(wikiDir, page.filename), serializePage(page));
    return { id: page.filename, path: join(wikiDir, page.filename) };
  });
}

/** Read one entry. Null when there is no such entry or its frontmatter does not parse. */
export function readEntry(project: string, id: string): EntryRecord | null {
  const wikiDir = entryWikiDir(project);
  return readUnderLock(wikiDir, null, () => {
    const page = readPageFile(wikiDir, id);
    return page ? toRecord(wikiDir, page) : null;
  });
}

/** Every readable wiki page of the project, sorted by id. Superseded entries are included; check lifecycle. */
export function listEntries(project: string): EntryRecord[] {
  const wikiDir = entryWikiDir(project);
  return readUnderLock<EntryRecord[]>(wikiDir, [], () => readdirSync(wikiDir)
    .filter(isEntryId)
    .sort()
    .flatMap(id => {
      const page = readPageFile(wikiDir, id);
      return page ? [toRecord(wikiDir, page)] : [];
    }));
}

/**
 * Replace an active entry with a new one. The old entry gets lifecycle superseded and valid_until set to the decision
 * day; the new entry gets valid_from set to the decision day and does not inherit the old valid_from.
 * Both pages are written under one journal, so the replacement is either not started or completed.
 */
export function replaceEntry(project: string, oldId: string, input: EntryInput): EntryRef {
  const wikiDir = entryWikiDir(project);
  return withEntryLock(wikiDir, () => {
    const old = readPageFile(wikiDir, oldId);
    if (!old) throw new Error(`no entry: ${oldId}`);
    const lifecycle = old.frontmatter.lifecycle ?? 'active';
    if (lifecycle !== 'active') throw new Error(`entry ${oldId} is already ${lifecycle}`);

    const decidedOn = decisionDay(input.decidedOn);
    const oldFrom = old.frontmatter.valid_from;
    if (oldFrom !== undefined && decidedOn < oldFrom) {
      throw new Error(`the decision day ${decidedOn} is before ${oldId} holds from ${oldFrom}`);
    }
    const now = nowIso();
    const replacement = newPage(input, decidedOn, now, [oldId]);
    if (replacement.filename === oldId) throw new Error('the replacement needs another title than the entry it replaces');
    if (existsSync(join(wikiDir, replacement.filename))) {
      throw new Error(`an entry already exists: ${replacement.filename}`);
    }
    const ended: WikiPage = {
      ...old,
      frontmatter: {
        ...old.frontmatter,
        updated: now,
        lifecycle: 'superseded',
        superseded_by: replacement.filename,
        valid_until: decidedOn,
        lifecycle_at: now,
      },
    };
    const pages: JournalPage[] = [replacement, ended].map(page => ({
      filename: page.filename,
      content: serializePage(page),
    }));
    atomicWriteFileSync(join(wikiDir, JOURNAL_FILE), JSON.stringify({ pages }));
    applyJournal(wikiDir, pages);
    return { id: replacement.filename, path: join(wikiDir, replacement.filename) };
  });
}

// ============================================================================
// Placement and locking
// ============================================================================

/**
 * The wiki directory of a project. Refuses a missing or empty path, a path that is not a directory, and the home
 * directory or a filesystem root: those cannot identify one project.
 */
function entryWikiDir(project: string): string {
  if (project.trim() === '') throw new Error('memory entries need a project directory, not an empty path');
  const dir = resolve(project);
  if (!isExistingDirectory(dir)) throw new Error(`memory entries need an existing project directory: ${project}`);
  const real = realpathSync(dir);
  if (real === parse(real).root || real === realpathOrSelf(resolve(homedir()))) {
    throw new Error(`memory entries cannot use ${real} as the project directory`);
  }
  const omcRoot = getGitTopLevel(dir) !== null ? getOmcRoot(blacklistRootOf(dir)) : projectOmcRoot(dir);
  return join(omcRoot, WIKI_DIR);
}

function isExistingDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Run fn under the wiki lock, after a leftover journal is finished. The lock file is the one the wiki storage uses. */
function withEntryLock<T>(wikiDir: string, fn: () => T): T {
  mkdirSync(wikiDir, { recursive: true });
  return withFileLockSync(lockPathFor(join(wikiDir, WIKI_LOCK_FILE)), () => {
    recoverJournal(wikiDir);
    return fn();
  }, { timeoutMs: 5_000, retryDelayMs: 50 });
}

/** Read under the wiki lock. A directory that does not exist has no entries, so it is not created. */
function readUnderLock<T>(wikiDir: string, empty: T, fn: () => T): T {
  if (!existsSync(wikiDir)) return empty;
  return withEntryLock(wikiDir, fn);
}

// ============================================================================
// Journal
// ============================================================================

function recoverJournal(wikiDir: string): void {
  const journal = join(wikiDir, JOURNAL_FILE);
  if (!existsSync(journal)) return;
  applyJournal(wikiDir, parseJournal(readFileSync(journal, 'utf-8')));
}

/** Write both pages, then remove the journal. Writing the same texts again is harmless, so a recovery may repeat it. */
function applyJournal(wikiDir: string, pages: JournalPage[]): void {
  for (const page of pages) {
    atomicWriteFileSync(join(wikiDir, page.filename), page.content);
  }
  unlinkSync(join(wikiDir, JOURNAL_FILE));
}

function parseJournal(raw: string): JournalPage[] {
  const parsed: unknown = JSON.parse(raw);
  const pages = typeof parsed === 'object' && parsed !== null ? (parsed as { pages?: unknown }).pages : undefined;
  if (!Array.isArray(pages) || !pages.every(isJournalPage)) {
    throw new Error(`the entry journal ${JOURNAL_FILE} is damaged; check the entries before removing it`);
  }
  return pages;
}

function isJournalPage(value: unknown): value is JournalPage {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.content === 'string' && typeof record.filename === 'string' && isEntryId(record.filename);
}

// ============================================================================
// Pages
// ============================================================================

/** A file name inside the wiki directory: a page file, with no path part. */
function isEntryId(id: string): boolean {
  return isPageFilename(id) && basename(id) === id && !id.includes('\\');
}

function readPageFile(wikiDir: string, id: string): WikiPage | null {
  if (!isEntryId(id)) return null;
  const path = join(wikiDir, id);
  if (!existsSync(path)) return null;
  const parsed = parseFrontmatter(readFileSync(path, 'utf-8'));
  return parsed ? { filename: id, frontmatter: parsed.frontmatter, content: parsed.content } : null;
}

function newPage(input: EntryInput, decidedOn: string, now: string, supersedes: string[]): WikiPage {
  if (input.title.trim() === '') throw new Error('an entry needs a title');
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

function toRecord(wikiDir: string, page: WikiPage): EntryRecord {
  const fm = page.frontmatter;
  return {
    id: page.filename,
    path: join(wikiDir, page.filename),
    title: fm.title,
    content: page.content,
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
  };
}

// ============================================================================
// Days
// ============================================================================

/** A decision day as YYYY-MM-DD; today in local time when none is given. */
function decisionDay(value: string | undefined): string {
  if (value === undefined) return localDay(new Date());
  const match = DATE_PATTERN.exec(value);
  if (!match) throw new Error(`decidedOn must be YYYY-MM-DD: ${value}`);
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`decidedOn is not a calendar day: ${value}`);
  }
  return value;
}

function localDay(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function nowIso(): string {
  return new Date().toISOString();
}
