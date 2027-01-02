/**
 * Wiki lifecycle operations (OMC_WIKI_HISTORY=1).
 *
 *   correct    a new page replaces one page, which becomes superseded
 *   edit       a new version of one page: the file name stays, and the fields the request leaves out
 *   withdraw   a page stops being served; nothing is removed
 *   supersede  one page replaces up to MAX_SUPERSEDED_PAGES pages
 *   restate    a page takes the state it is given: active, withdrawn, or superseded by another page
 *   merge      a duplicate page moves to archive/ and its links point to the survivor
 *   undo       reverts an earlier operation: the content kept in the history is written back as a new version
 *
 * Every operation runs under the wiki lock and writes through writePageUnsafe, so each
 * replaced version stays in the history. The receipt, .receipts/<requestId>.json, lists
 * the effects. A repeated request id returns that receipt and changes nothing. An interruption that stopped a correct, withdraw,
 * supersede, restate or undo before its receipt is completed by the repeat.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklistedInWiki } from '../../lib/memory-guard/blacklist.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { type Claim, listClaims, readClaim, writeClaimUnsafe } from './claims.js';
import {
  appendSnapshotUnsafe,
  historyEnabled,
  type HistoryRow,
  readHistoryRows,
  readSnapshotBytes,
  recordedSince,
  revisionAfterRows,
  sha256Hex,
  unarchiveHistoryUnsafe,
} from './history.js';
import {
  appendLogUnsafe,
  ensureWikiDir,
  extractWikiLinkNames,
  getWikiDir,
  isActivePage,
  isPageFilename,
  pageFileExists,
  parseFrontmatter,
  readAllPages,
  readPage,
  resolvePageFilename,
  serializePage,
  standsIn,
  updateIndexUnsafe,
  withWikiLock,
  writePageUnsafe,
  type WikiRoot,
} from './storage.js';
import { unreadableRelationsReason } from './relations.js';
import { WIKI_SCHEMA_VERSION, type WikiCategory, type WikiOrigin, type WikiPage, type WikiPageFrontmatter } from './types.js';

/** Directory of request receipts under the wiki directory; claim writes share it. */
export const RECEIPTS_DIR = '.receipts';
const ARCHIVE_DIR = 'archive';
/** Most pages one supersede operation may replace. */
export const MAX_SUPERSEDED_PAGES = 25;
/** The frontmatter fields that hold the lifecycle state of a page. */
export const STATE_KEYS = ['lifecycle', 'superseded_by', 'supersedes', 'valid_from', 'valid_until', 'lifecycle_at', 'lifecycle_reason'] as const;
/** The shape of a request id; a receipt is stored under it. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** Source prefix of a note of the Claude Code memory that an entry replaced; the sources hold `claude-note:<path>#sha256:<hex>`. */
export const NOTE_SOURCE_PREFIX = 'claude-note:';
/** Source prefix of the note of the project memory a page was moved from; the sources hold `moved-note:<id>`. */
export const MOVED_NOTE_SOURCE_PREFIX = 'moved-note:';
/** The id of a moved note: one run of printable characters, so the source stays on one line. */
const MOVED_NOTE_ID_PATTERN = /^[^\s\p{Cc}]{1,128}$/u;

/** The source a page holds for the note it was moved from. Refuses an id that does not read back as one. */
export function movedNoteSource(id: string): string {
  if (!MOVED_NOTE_ID_PATTERN.test(id)) {
    throw new Error('movedFromNote: use 1 to 128 characters, with no space and no control character');
  }
  return `${MOVED_NOTE_SOURCE_PREFIX}${id}`;
}

/** Refuses a source that names the note a page was moved from: that note is given as movedFromNote, never as a source. */
export function assertNoMovedNoteSource(sources: readonly string[] | undefined): void {
  if (sources?.some(source => source.startsWith(MOVED_NOTE_SOURCE_PREFIX))) {
    throw new Error('sources: a note a page was moved from is given as movedFromNote');
  }
}

/** The id of the note a page was moved from, read from its sources; undefined when there is none or its source does not read. */
export function movedNoteOf(sources: readonly string[]): string | undefined {
  for (const source of sources) {
    if (!source.startsWith(MOVED_NOTE_SOURCE_PREFIX)) continue;
    const id = source.slice(MOVED_NOTE_SOURCE_PREFIX.length);
    if (MOVED_NOTE_ID_PATTERN.test(id)) return id;
  }
  return undefined;
}

/** The lifecycle state of a page: active, withdrawn, or superseded by the page `by` names. */
export interface PageState {
  kind: 'active' | 'withdrawn' | 'superseded';
  by?: string;
}

type WikiLifecycleBody =
  | {
    action: 'correct';
    page: string;
    title: string;
    content: string;
    tags?: string[];
    category?: WikiCategory;
    aliases?: string[];
    /** Left out: the page keeps its own. Given: the note sources the page holds are kept too. */
    sources?: string[];
    /** The note of the project memory the page was moved from. Left out: the page keeps its own. null: cleared. */
    movedFromNote?: string | null;
    confidence?: WikiPageFrontmatter['confidence'];
    /** Left out: the page keeps its own. null or empty: cleared. */
    origin?: WikiOrigin | null;
    evidence?: string | null;
    about?: string[] | null;
    /** Day (YYYY-MM-DD) the new content takes effect: the replaced page ends on it, the new one starts on it. */
    decidedAt?: string;
    /** sha256 of the page file as the caller read it; refuses when the file changed since, also by hand. */
    expectedSha256?: string;
    expectedRevision: number;
    requestId: string;
    reason: string;
  }
  | {
    action: 'edit';
    page: string;
    /** Left out: the page keeps its title. */
    title?: string;
    content: string;
    /** sha256 of the page file as the caller read it; refuses when the file changed since, also by hand. */
    expectedSha256?: string;
    expectedRevision: number;
    /** Left out: the page keeps its own. A list that is empty clears it. */
    tags?: string[];
    category?: WikiCategory;
    aliases?: string[] | null;
    about?: string[] | null;
    origin?: WikiOrigin | null;
    evidence?: string | null;
    /** Left out: the page keeps its sources. Given: the note sources the page holds are kept too. */
    sources?: string[];
    /** The note of the project memory the page was moved from. Left out: the page keeps its own. null: cleared. */
    movedFromNote?: string | null;
    confidence?: WikiPageFrontmatter['confidence'];
    /** Day (YYYY-MM-DD) the new content takes effect; the page then holds from it. */
    decidedAt?: string;
    requestId: string;
    reason: string;
  }
  | { action: 'withdraw'; page: string; expectedRevision: number; requestId: string; reason: string }
  | {
    action: 'supersede';
    page: string;
    replaces: string[];
    /** Day (YYYY-MM-DD) the replaced pages end on and the page takes effect on. */
    decidedAt?: string;
    expectedRevision: number;
    requestId: string;
    reason: string;
  }
  | { action: 'restate'; page: string; state: PageState; expectedRevision: number; requestId: string; reason: string }
  | { action: 'merge'; page: string; other: string; expectedRevision?: number; requestId: string; reason: string }
  | { action: 'undo'; target: string; requestId: string; reason: string };

/** One lifecycle request. `at` is the event time the operation is recorded at (ISO 8601); left out, the time of the call is used. */
export type WikiLifecycleInput = WikiLifecycleBody & { at?: string };

/** The link fields of a claim: its subject, and the from and to of a relation claim. */
const CLAIM_LINK_FIELDS = ['subject', 'from', 'to'] as const;
type ClaimLinks = Partial<Record<(typeof CLAIM_LINK_FIELDS)[number], string>>;

/** What one operation did to the files. */
export type WikiLifecycleEffect =
  | { kind: 'write'; filename: string; revisionBefore: number; revisionAfter: number; sha256After: string }
  | { kind: 'create'; filename: string; revisionAfter: number; sha256After: string }
  | { kind: 'archive'; filename: string; sha256: string; revision: number }
  /**
   * filename is the merged page; survivor is the page the links name now; before holds the links the merge moved, with the page each named;
   * supersededBy holds the replacements the claim had before the merge, which an undo leaves as they are
   */
  | { kind: 'claim'; filename: string; claimId: string; survivor: string; before: ClaimLinks; supersededBy: string[] };

export interface WikiLifecycleReceipt {
  requestId: string;
  action: WikiLifecycleInput['action'];
  /** The request with file names, as it was applied; a repeat with the same id must match it */
  request: WikiLifecycleInput;
  recordedAt: string;
  effects: WikiLifecycleEffect[];
  /** For undo: the request id of the operation it reverted */
  target?: string;
  /** For an operation: the request id of the undo that reverted it */
  undoneBy?: string;
}

type WriteEffect = Extract<WikiLifecycleEffect, { kind: 'write' }>;

function toFilename(page: string): string {
  return page.endsWith('.md') ? page : `${page}.md`;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** The time an operation is recorded at: the request's event time, or the time of the call. */
function eventNow(request: { at?: string }): string {
  return request.at ?? nowIso();
}

/**
 * The `lifecycle_at` of a change of a page's state: `now`, or one millisecond after the page's own when that is not earlier (two
 * operations in one millisecond, a clock that went back). The import takes a state from a bundle only with a later one.
 */
function stateTime(page: Pick<WikiPage, 'frontmatter'>, now: string): string {
  const previous = Date.parse(page.frontmatter.lifecycle_at ?? '');
  return previous >= Date.parse(now) ? new Date(previous + 1).toISOString() : now;
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}

/** JSON with the keys of every object sorted: equal requests have equal text. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
}

function normalizeRequest(input: WikiLifecycleInput): WikiLifecycleInput {
  if (input.at !== undefined && Number.isNaN(Date.parse(input.at))) throw new Error('at: use an ISO 8601 time');
  const request = normalizeBody(input);
  return input.at === undefined ? request : { ...request, at: new Date(input.at).toISOString() };
}

function normalizeBody(input: WikiLifecycleInput): WikiLifecycleInput {
  if (!REQUEST_ID_PATTERN.test(input.requestId)) {
    throw new Error('requestId: use 1 to 128 letters, digits, dots, dashes or underscores');
  }
  switch (input.action) {
    case 'undo':
      if (!REQUEST_ID_PATTERN.test(input.target)) {
        throw new Error('target: use 1 to 128 letters, digits, dots, dashes or underscores');
      }
      return input;
    case 'correct':
    case 'edit':
      if (typeof input.movedFromNote === 'string') movedNoteSource(input.movedFromNote);
      assertNoMovedNoteSource(input.sources);
      return { ...input, page: toFilename(input.page) };
    case 'supersede':
      return { ...input, page: toFilename(input.page), replaces: input.replaces.map(toFilename) };
    case 'merge':
      return { ...input, page: toFilename(input.page), other: toFilename(input.other) };
    default:
      return { ...input, page: toFilename(input.page) };
  }
}

function receiptPath(root: WikiRoot, requestId: string): string {
  return join(getWikiDir(root), RECEIPTS_DIR, `${requestId}.json`);
}

export function readReceipt(root: WikiRoot, requestId: string): WikiLifecycleReceipt | null {
  const path = receiptPath(root, requestId);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf-8')) as WikiLifecycleReceipt;
}

function writeReceipt(root: WikiRoot, receipt: WikiLifecycleReceipt): void {
  mkdirSync(join(getWikiDir(root), RECEIPTS_DIR), { recursive: true });
  atomicWriteFileSync(receiptPath(root, receipt.requestId), `${JSON.stringify(receipt, null, 2)}\n`);
}

function loadPage(root: WikiRoot, filename: string): WikiPage {
  // Reserved names (index.md, log.md, environment.md, SCHEMA.md) are not pages; refuse them before any write.
  if (!isPageFilename(filename)) throw new Error(`${filename} is not a wiki page`);
  const page = readPage(root, filename);
  if (!page) throw new Error(`wiki page not found: ${filename}`);
  return page;
}

function requireActive(page: WikiPage): void {
  if (!isActivePage(page)) {
    throw new Error(`${page.filename} is ${page.frontmatter.lifecycle ?? 'of an unknown lifecycle'}, not active`);
  }
}

function requireRevision(page: WikiPage, expected: number | undefined): void {
  if (expected === undefined) return;
  const current = page.frontmatter.revision ?? 1;
  if (current !== expected) {
    throw new Error(`revision_mismatch: ${page.filename} is at revision ${current}, expected ${expected}`);
  }
}

/** Today as YYYY-MM-DD in local time, or the day of the given date in local time. */
export function localDay(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** A decision day: YYYY-MM-DD, a real calendar day, not later than today in local time. */
export function checkDecidedAt(day: string, today: string = localDay(new Date())): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new Error(`decidedAt must be YYYY-MM-DD: ${day}`);
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, date));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== date) {
    throw new Error(`decidedAt is not a calendar day: ${day}`);
  }
  if (day > today) throw new Error(`decidedAt ${day} is after today ${today}`);
  return day;
}

/** A decision day cannot be before the day the page already holds from. */
function requireDecidedAfter(page: WikiPage, decidedAt: string | undefined): void {
  const from = page.frontmatter.valid_from;
  if (decidedAt !== undefined && from !== undefined && decidedAt < from) {
    throw new Error(`the decision day ${decidedAt} is before ${page.filename} holds from ${from}`);
  }
}

/** The file must still hold the bytes the caller read: a change made by hand or by another write is not overwritten. */
function requireUnchangedFile(root: WikiRoot, page: WikiPage, expected: string | undefined): void {
  if (expected === undefined) return;
  const current = sha256Hex(readFileSync(join(getWikiDir(root), page.filename)));
  if (current !== expected) {
    throw new Error(`hash_mismatch: ${page.filename} changed since it was read; read it again before replacing it`);
  }
}

function supersededPage(page: WikiPage, by: string, at: string, reason: string, decidedAt?: string): WikiPage {
  return {
    ...page,
    frontmatter: {
      ...page.frontmatter,
      lifecycle: 'superseded',
      superseded_by: by,
      lifecycle_at: stateTime(page, at),
      lifecycle_reason: reason,
      ...(decidedAt !== undefined ? { valid_until: decidedAt } : {}),
    },
  };
}

/**
 * Write a page and record the revision change and the hash of the new bytes. `at` is the event time of the operation: the version
 * the write replaces is superseded at it, as the replacement's lifecycle_at is. MUST be called inside withWikiLock.
 */
function writeTracked(root: WikiRoot, page: WikiPage, requestId: string, op: string, effects: WikiLifecycleEffect[], at: string): void {
  writePageUnsafe(root, page, { op, requestId, at });
  // The write stored the replaced version under the revision one below the new one.
  const revisionAfter = page.frontmatter.revision ?? 1;
  const effect: WriteEffect = {
    kind: 'write',
    filename: page.filename,
    revisionBefore: revisionAfter - 1,
    revisionAfter,
    sha256After: sha256Hex(readFileSync(join(getWikiDir(root), page.filename))),
  };
  effects.push(effect);
}

type CorrectRequest = Extract<WikiLifecycleInput, { action: 'correct' }>;
type OwnFields = Pick<WikiPageFrontmatter, 'origin' | 'evidence' | 'about' | 'valid_from' | 'valid_until'>;

/** A request's value for an optional field: left out keeps the page's own, null clears it. */
function carried<T>(requested: T | null | undefined, own: T | undefined): T | undefined {
  return requested === undefined ? own : requested ?? undefined;
}

/** The own fields the new page gets from the request, and from the replaced page for every field the request leaves out. */
function ownOverrides(original: WikiPage, request: CorrectRequest): OwnFields {
  const fm = original.frontmatter;
  return {
    origin: carried(request.origin, fm.origin),
    evidence: carried(request.evidence, fm.evidence),
    about: carried(request.about, fm.about),
    valid_from: request.decidedAt ?? fm.valid_from,
    valid_until: request.decidedAt === undefined ? fm.valid_until : undefined,
  };
}

/** The raw lines of `about` in a page's extra: its `about` is a scalar or a block this version does not read. */
function rawAboutLines(extra: string[] | undefined): string[] {
  const lines = extra ?? [];
  const start = lines.findIndex(line => /^about\s*:/.test(line));
  if (start === -1) return [];
  let end = start + 1;
  while (end < lines.length && !/^[^\s#-]/.test(lines[end])) end++;
  return lines.slice(start, end);
}

/** A list that holds no item is not written: the field is left out of the page. */
function nonEmpty<T extends readonly unknown[]>(items: T | undefined): T | undefined {
  return items && items.length > 0 ? items : undefined;
}

/**
 * The sources a correct or an edit gives its page: the ones the request names, with the note sources the page holds, which a
 * replacement keeps. Left out, the page keeps its own sources. The note the page was moved from is the page's own unless the
 * request names one (movedFromNote): a note id replaces it, and null removes it.
 */
function sourcesWithNotes(page: WikiPage, requested: string[] | undefined, movedFromNote: string | null | undefined): string[] {
  const own = page.frontmatter.sources;
  const kept = requested === undefined
    ? own
    : [...requested, ...own.filter(source => source.startsWith(NOTE_SOURCE_PREFIX) && !requested.includes(source))];
  if (movedFromNote === undefined) {
    return requested === undefined ? kept : [...kept, ...own.filter(source => source.startsWith(MOVED_NOTE_SOURCE_PREFIX))];
  }
  const rest = kept.filter(source => !source.startsWith(MOVED_NOTE_SOURCE_PREFIX));
  return movedFromNote === null ? rest : [...rest, movedNoteSource(movedFromNote)];
}

/** The aliases a correct's replacement takes: the request's, or the replaced page's when it names none; never the new title. */
function replacementAliases(original: WikiPage, request: CorrectRequest): string[] {
  return (request.aliases ?? original.frontmatter.aliases ?? []).filter(alias => alias !== request.title);
}

/** The raw `about` lines a correct's replacement takes: the replaced page's, when the request leaves `about` out. */
function replacementAboutLines(original: WikiPage, request: CorrectRequest): string[] {
  return request.about === undefined ? rawAboutLines(original.frontmatter.extra) : [];
}

/**
 * Only the own fields that hold a value: an empty one is not written. An empty `about` is written when raw `about` lines
 * go with it, because it is the empty list those lines stand in for.
 */
function ownFieldsOf(fields: Partial<OwnFields>, rawAbout: string[]): Partial<OwnFields> {
  const { origin, evidence, about, valid_from, valid_until } = fields;
  return {
    ...(origin ? { origin } : {}),
    ...(evidence ? { evidence } : {}),
    ...(about && (about.length > 0 || rawAbout.length > 0) ? { about } : {}),
    ...(valid_from ? { valid_from } : {}),
    ...(valid_until ? { valid_until } : {}),
  };
}

/** Content with LF line endings and no surrounding blank lines: the form parseFrontmatter reads a page back in. */
function comparableContent(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

/**
 * A replacement an interrupted correct left behind: it supersedes the page and holds the content, tags, category, aliases,
 * sources, confidence and own fields the request gives. A request that gives other ones does not finish it.
 */
function isInterruptedReplacement(
  replacement: WikiPage,
  original: WikiPage,
  request: CorrectRequest,
  content: string,
): boolean {
  const supersedes = replacement.frontmatter.supersedes ?? [];
  return supersedes.length === 1 && supersedes[0] === original.filename
    && comparableContent(replacement.content) === comparableContent(content)
    && (request.tags === undefined || canonical(request.tags) === canonical(replacement.frontmatter.tags))
    && (request.category === undefined || request.category === replacement.frontmatter.category)
    && (request.aliases === undefined || canonical(replacementAliases(original, request)) === canonical(replacement.frontmatter.aliases ?? []))
    && ((request.sources === undefined && request.movedFromNote === undefined)
      || canonical(sourcesWithNotes(original, request.sources, request.movedFromNote)) === canonical(replacement.frontmatter.sources))
    && (request.confidence === undefined || request.confidence === replacement.frontmatter.confidence)
    && canonical(ownFieldsOf(ownOverrides(original, request), replacementAboutLines(original, request)))
      === canonical(ownFieldsOf(replacement.frontmatter, rawAboutLines(replacement.frontmatter.extra)));
}

/** True when the page's last write superseded it for this request, so the interrupted correct got that far. */
function supersededByRequest(root: WikiRoot, page: WikiPage, by: string, requestId: string): boolean {
  if (page.frontmatter.superseded_by !== by) return false;
  const rows = readHistoryRows(getWikiDir(root), page.filename);
  const last = rows[rows.length - 1];
  return last?.op === 'correct' && last.requestId === requestId;
}

/**
 * Complete a correct that an interruption stopped after it wrote the replacement. The replacement is not written again:
 * the superseded version is written when it was not yet, and the effects are rebuilt from the files as they stand.
 */
function finishCorrect(
  root: WikiRoot,
  original: WikiPage,
  replacement: WikiPage,
  request: Extract<WikiLifecycleInput, { action: 'correct' }>,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  const created: WikiLifecycleEffect = {
    kind: 'create',
    filename: replacement.filename,
    revisionAfter: replacement.frontmatter.revision ?? 1,
    sha256After: sha256Hex(readFileSync(join(getWikiDir(root), replacement.filename))),
  };
  if (isActivePage(original)) {
    // The original is still served, so the revision and bytes the request named and the replacement's state must still hold.
    requireRevision(original, request.expectedRevision);
    requireUnchangedFile(root, original, request.expectedSha256);
    requireActive(replacement);
    effects.push(created);
    const at = replacement.frontmatter.created;
    writeTracked(root, supersededPage(original, replacement.filename, at, request.reason, request.decidedAt), requestId, 'correct', effects, at);
    return;
  }
  effects.push(created);
  // The interrupted run wrote the superseded version last, so only its receipt is missing.
  if (!supersededByRequest(root, original, replacement.filename, requestId)) requireActive(original);
  const revisionAfter = original.frontmatter.revision ?? 1;
  effects.push({
    kind: 'write',
    filename: original.filename,
    revisionBefore: revisionAfter - 1,
    revisionAfter,
    sha256After: sha256Hex(readFileSync(join(getWikiDir(root), original.filename))),
  });
}

/**
 * The replacement takes the relations whose quote the new content still holds. The others stay with the replaced page.
 * A repeat of a request that an interruption stopped is completed by finishCorrect.
 */
function correct(
  root: WikiRoot,
  request: Extract<WikiLifecycleInput, { action: 'correct' }>,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  assertNotBlacklistedInWiki(root, [
    request.title, request.content, request.movedFromNote ?? '', ...(request.aliases ?? []), ...(request.sources ?? []),
  ]);
  const decidedAt = request.decidedAt === undefined ? undefined : checkDecidedAt(request.decidedAt);
  const original = loadPage(root, request.page);
  requireDecidedAfter(original, decidedAt);
  const filename = resolvePageFilename(root, request.title);
  const existing = filename === original.filename ? null : readPage(root, filename);
  const content = `\n# ${request.title}\n\n${request.content}\n`;
  if (existing && isInterruptedReplacement(existing, original, request, content)) {
    finishCorrect(root, original, existing, request, requestId, effects);
    return;
  }
  requireActive(original);
  requireRevision(original, request.expectedRevision);
  requireUnchangedFile(root, original, request.expectedSha256);
  if (filename === original.filename) throw new Error('the replacement needs another title than the page it replaces');
  if (existing) throw new Error(`a page already exists: ${filename}`);
  // A page file whose frontmatter does not parse reads as null: replacing it would overwrite the user's text.
  if (pageFileExists(root, filename)) throw new Error(`a page already exists but cannot be read: ${filename}`);

  const now = eventNow(request);
  const relations = (original.frontmatter.relations ?? []).filter(relation => content.includes(relation.evidence));
  const aliases = replacementAliases(original, request);
  const rawAbout = replacementAboutLines(original, request);
  const replacement: WikiPage = {
    filename,
    frontmatter: {
      title: request.title,
      tags: request.tags ?? original.frontmatter.tags,
      created: now,
      updated: now,
      sources: sourcesWithNotes(original, request.sources, request.movedFromNote),
      links: unique(extractWikiLinkNames(content).map(name => resolvePageFilename(root, name)))
        .filter(link => link !== filename),
      category: request.category ?? original.frontmatter.category,
      confidence: request.confidence ?? original.frontmatter.confidence,
      schemaVersion: WIKI_SCHEMA_VERSION,
      ...(aliases.length > 0 ? { aliases } : {}),
      ...ownFieldsOf(ownOverrides(original, request), rawAbout),
      ...(relations.length > 0 ? { relations } : {}),
      ...(rawAbout.length > 0 ? { extra: rawAbout } : {}),
      supersedes: [original.filename],
      lifecycle_at: now,
    },
    content,
  };
  writePageUnsafe(root, replacement, { op: 'correct', requestId });
  effects.push({
    kind: 'create',
    filename,
    revisionAfter: replacement.frontmatter.revision ?? 1,
    sha256After: sha256Hex(readFileSync(join(getWikiDir(root), filename))),
  });
  writeTracked(root, supersededPage(original, filename, now, request.reason, decidedAt), requestId, 'correct', effects, now);
}

/**
 * A new version of the page: the file name, the title and the id stay, and the content is replaced. Under OMC_MEMORY=1 the recall
 * approval goes too: recall and recall_summary describe the replaced text, so the new text needs them again. The replaced version
 * stays in the history, so undo writes it back, with its recall and recall_summary.
 */
function edit(
  root: WikiRoot,
  request: Extract<WikiLifecycleInput, { action: 'edit' }>,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  assertNotBlacklistedInWiki(root, [
    request.title ?? '', request.content, request.evidence ?? '', request.movedFromNote ?? '', ...(request.about ?? []),
    ...(request.tags ?? []), ...(request.aliases ?? []), ...(request.sources ?? []),
  ]);
  const page = loadPage(root, request.page);
  requireActive(page);
  requireRevision(page, request.expectedRevision);
  requireUnchangedFile(root, page, request.expectedSha256);
  const decidedAt = request.decidedAt === undefined ? undefined : checkDecidedAt(request.decidedAt);
  requireDecidedAfter(page, decidedAt);
  const fm = page.frontmatter;
  const title = request.title ?? fm.title;
  const content = `\n# ${title}\n\n${request.content}\n`;
  // Every field the request leaves out keeps its value; a list given empty, or null for a field, clears it. A list this version
  // cannot read is an empty stand-in that keeps its raw lines: it is kept as it is, and a write that sets the field replaces it.
  const about = request.about === undefined ? fm.about : nonEmpty(request.about ?? undefined);
  const aliases = request.aliases === undefined ? fm.aliases : nonEmpty(request.aliases ?? undefined);
  const links = standsIn(fm.links)
    ? fm.links
    : unique(extractWikiLinkNames(content).map(name => resolvePageFilename(root, name))).filter(link => link !== page.filename);
  writeTracked(root, {
    filename: page.filename,
    content,
    frontmatter: {
      ...fm,
      title,
      tags: request.tags ?? fm.tags,
      category: request.category ?? fm.category,
      aliases,
      about,
      origin: carried(request.origin, fm.origin),
      evidence: carried(request.evidence, fm.evidence),
      sources: sourcesWithNotes(page, request.sources, request.movedFromNote),
      confidence: request.confidence ?? fm.confidence,
      valid_from: decidedAt ?? fm.valid_from,
      valid_until: decidedAt === undefined ? fm.valid_until : undefined,
      ...(memorySwitch('memory', process.env) ? { recall: undefined, recall_summary: undefined } : {}),
      links,
      updated: eventNow(request),
    },
  }, requestId, 'edit', effects, eventNow(request));
}

/** The effect of a write that an interruption left in place: the revision is one above the version it replaced. */
function effectOfWrite(root: WikiRoot, page: WikiPage): WriteEffect {
  const revisionAfter = page.frontmatter.revision ?? 1;
  return {
    kind: 'write',
    filename: page.filename,
    revisionBefore: revisionAfter - 1,
    revisionAfter,
    sha256After: sha256Hex(readFileSync(join(getWikiDir(root), page.filename))),
  };
}

/** The effect of a restate write an interruption left in place: the write replaced the revision its history row names. */
function effectOfRestateRow(root: WikiRoot, filename: string, row: HistoryRow): WriteEffect {
  return {
    kind: 'write',
    filename,
    revisionBefore: row.revision,
    revisionAfter: row.revision + 1,
    sha256After: sha256Hex(readFileSync(join(getWikiDir(root), filename))),
  };
}

/** True when the last write to the page was the operation `op` of this request, so an interruption left it before the receipt. */
function writtenBy(root: WikiRoot, page: WikiPage, op: string, requestId: string): boolean {
  const rows = readHistoryRows(getWikiDir(root), page.filename);
  const last = rows[rows.length - 1];
  return last?.op === op && last.requestId === requestId;
}

/** The request id of the write that last replaced the page's version, when that write was `op`; null otherwise. */
export function lastRequestOf(root: WikiRoot, filename: string, op: string): string | null {
  const rows = readHistoryRows(getWikiDir(root), filename);
  const last = rows[rows.length - 1];
  return last?.op === op && last.requestId !== undefined ? last.requestId : null;
}

/** The history row of the restate write a request made to a page, or undefined. Later writes to the page do not hide it. */
export function restateRowOf(root: WikiRoot, filename: string, requestId: string): HistoryRow | undefined {
  return readHistoryRows(getWikiDir(root), filename).find(row => row.op === 'restate' && row.requestId === requestId);
}

/** The operation of the last write to a page, or undefined when the page has no history. */
function lastOpOf(root: WikiRoot, filename: string): string | undefined {
  const rows = readHistoryRows(getWikiDir(root), filename);
  return rows[rows.length - 1]?.op;
}

function withdraw(
  root: WikiRoot,
  request: Extract<WikiLifecycleInput, { action: 'withdraw' }>,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  const page = loadPage(root, request.page);
  // An interruption withdrew the page already: it is completed with its receipt and not withdrawn again.
  if (page.frontmatter.lifecycle === 'withdrawn' && writtenBy(root, page, 'withdraw', requestId)) {
    effects.push(effectOfWrite(root, page));
    return;
  }
  requireActive(page);
  requireRevision(page, request.expectedRevision);
  writeTracked(root, {
    ...page,
    frontmatter: {
      ...page.frontmatter,
      lifecycle: 'withdrawn',
      lifecycle_at: stateTime(page, eventNow(request)),
      lifecycle_reason: request.reason,
    },
  }, requestId, 'withdraw', effects, eventNow(request));
}

function supersede(
  root: WikiRoot,
  request: Extract<WikiLifecycleInput, { action: 'supersede' }>,
  requestId: string,
  effects: WikiLifecycleEffect[],
): void {
  if (request.replaces.length === 0 || request.replaces.length > MAX_SUPERSEDED_PAGES) {
    throw new Error(`supersede takes at least one and at most ${MAX_SUPERSEDED_PAGES} replaced pages`);
  }
  const decidedAt = request.decidedAt === undefined ? undefined : checkDecidedAt(request.decidedAt);
  const survivor = loadPage(root, request.page);
  const replaces = unique(request.replaces);
  if (replaces.includes(survivor.filename)) throw new Error('a page cannot supersede itself');
  // An interruption may have written the survivor already (it is written last): the request id marks it, and it is not written again.
  const survivorDone = replaces.every(name => (survivor.frontmatter.supersedes ?? []).includes(name))
    && writtenBy(root, survivor, 'supersede', requestId);
  if (!survivorDone) {
    requireActive(survivor);
    requireRevision(survivor, request.expectedRevision);
    requireDecidedAfter(survivor, decidedAt);
  }
  // Check every replaced page before the first write. A page an interruption superseded for this request is completed, not written again.
  const replaced = replaces.map(filename => {
    const page = loadPage(root, filename);
    const done = page.frontmatter.lifecycle === 'superseded'
      && page.frontmatter.superseded_by === survivor.filename
      && writtenBy(root, page, 'supersede', requestId);
    if (!done) {
      requireActive(page);
      requireDecidedAfter(page, decidedAt);
    }
    return { page, done };
  });

  const now = eventNow(request);
  for (const { page, done } of replaced) {
    if (done) effects.push(effectOfWrite(root, page));
    else writeTracked(root, supersededPage(page, survivor.filename, now, request.reason, decidedAt), requestId, 'supersede', effects, now);
  }
  if (survivorDone) {
    effects.push(effectOfWrite(root, survivor));
    return;
  }
  writeTracked(root, {
    ...survivor,
    frontmatter: {
      ...survivor.frontmatter,
      ...(decidedAt !== undefined ? { valid_from: decidedAt } : {}),
      supersedes: unique([...(survivor.frontmatter.supersedes ?? []), ...replaces]),
      lifecycle_at: stateTime(survivor, now),
    },
  }, requestId, 'supersede', effects, now);
}

/** The lifecycle state of a page, or null when its lifecycle value is unknown. */
export function pageStateOf(page: WikiPage): PageState | null {
  const { lifecycle, superseded_by: by } = page.frontmatter;
  if (lifecycle === 'superseded') return { kind: 'superseded', ...(by === undefined ? {} : { by }) };
  if (lifecycle === 'withdrawn') return { kind: 'withdrawn' };
  return isActivePage(page) ? { kind: 'active' } : null;
}

/** The page in the given state: the fields of the previous state are cleared, the rest of the frontmatter is kept. */
function withState(page: WikiPage, state: PageState, at: string, reason: string | undefined): WikiPage {
  const frontmatter: WikiPageFrontmatter = { ...page.frontmatter, lifecycle_at: stateTime(page, at) };
  delete frontmatter.lifecycle;
  delete frontmatter.superseded_by;
  delete frontmatter.lifecycle_reason;
  if (state.kind !== 'active') {
    frontmatter.lifecycle = state.kind;
    if (reason !== undefined) frontmatter.lifecycle_reason = reason;
  }
  if (state.by !== undefined) frontmatter.superseded_by = state.by;
  return { ...page, frontmatter };
}

/** The stored version a write replaced. */
function versionBefore(root: WikiRoot, effect: WriteEffect): WikiPage | null {
  const bytes = readSnapshotBytes(getWikiDir(root), effect.filename, effect.revisionBefore);
  const parsed = bytes === null ? null : parseFrontmatter(bytes.toString('utf-8'));
  return parsed === null ? null : { filename: effect.filename, ...parsed };
}

/**
 * Moves the name of a page from the `supersedes` of one page to that of another. Each write is skipped when it is already done.
 * `op` is the operation the write records: a restate's, or the undo of one.
 */
function moveBacklink(
  root: WikiRoot,
  filename: string,
  from: string | undefined,
  to: string | undefined,
  requestId: string,
  at: string,
  op: 'restate' | 'undo',
): void {
  if (from === to) return;
  const write = (page: WikiPage, names: string[]): void => {
    const frontmatter: WikiPageFrontmatter = { ...page.frontmatter, supersedes: names, lifecycle_at: stateTime(page, at) };
    if (names.length === 0) delete frontmatter.supersedes;
    writePageUnsafe(root, { ...page, frontmatter }, { op, requestId, at });
  };
  const older = from === undefined ? null : readPage(root, from);
  const held = older?.frontmatter.supersedes ?? [];
  if (older !== null && held.includes(filename)) write(older, held.filter(name => name !== filename));
  const newer = to === undefined ? null : readPage(root, to);
  const names = newer?.frontmatter.supersedes ?? [];
  if (newer !== null && !names.includes(filename)) write(newer, [...names, filename]);
}

/** Sets the state of one page. The page is written first, then the back links; only the page is an effect. */
function restate(root: WikiRoot, request: Extract<WikiLifecycleInput, { action: 'restate' }>, requestId: string, effects: WikiLifecycleEffect[]): void {
  const { state } = request;
  if ((state.kind === 'superseded') !== (state.by !== undefined)) throw new Error('restate: a superseded state names its page, and no other state does');
  const page = loadPage(root, request.page);
  if (state.by === page.filename) throw new Error('a page cannot supersede itself');
  const now = eventNow(request);
  // An interruption stopped before the receipt: the page has the state, and its history the restate write, even when a later write followed.
  const interrupted = canonical(pageStateOf(page)) === canonical(state) ? restateRowOf(root, page.filename, requestId) : undefined;
  const written: WikiLifecycleEffect[] = [];
  if (interrupted !== undefined) {
    written.push(effectOfRestateRow(root, page.filename, interrupted));
  } else {
    requireRevision(page, request.expectedRevision);
    if (state.by !== undefined) loadPage(root, state.by);
    if (state.kind === 'active') assertNotBlacklistedInWiki(root, [serializePage(page)]);
    writeTracked(root, withState(page, state, now, request.reason), requestId, 'restate', written, now);
  }
  effects.push(...written);
  const [effect] = written;
  const before = effect.kind === 'write' ? versionBefore(root, effect) : null;
  moveBacklink(root, page.filename, before?.frontmatter.superseded_by, state.by, requestId, now, 'restate');
}

/**
 * The page with the links, relations and superseded_by that name the merged page pointed at the survivor, or null when
 * it names the merged page nowhere.
 */
function redirectLinks(root: WikiRoot, page: WikiPage, other: WikiPage, survivor: WikiPage, now: string): WikiPage | null {
  const names = new Set(
    extractWikiLinkNames(page.content).filter(name => resolvePageFilename(root, name) === other.filename),
  );
  const linksToOther = page.frontmatter.links.includes(other.filename);
  const relationsToOther = (page.frontmatter.relations ?? []).some(relation => relation.to === other.filename);
  const supersededByOther = page.frontmatter.superseded_by === other.filename;
  if (names.size === 0 && !linksToOther && !relationsToOther && !supersededByOther) return null;

  const renameLinks = (text: string): string => text.replace(/\[\[([^\]]+)\]\]/g, (match: string, inner: string) =>
    names.has(inner.trim()) ? `[[${survivor.frontmatter.title}]]` : match);
  const content = renameLinks(page.content);
  // An empty links list stays the same array, so an unreadable links line the page keeps is kept by this write.
  const links = page.frontmatter.links.length === 0
    ? page.frontmatter.links
    : unique(page.frontmatter.links.map(link => (link === other.filename ? survivor.filename : link)))
      .filter(link => link !== page.filename);
  // A relation's evidence is a quote of the content, so the links it names are renamed the same way.
  const relations = (page.frontmatter.relations ?? []).map(relation => ({
    ...relation,
    evidence: renameLinks(relation.evidence),
    ...(relation.to === other.filename ? { to: survivor.filename } : {}),
  }));
  return {
    ...page,
    content,
    frontmatter: {
      ...page.frontmatter,
      links,
      ...(page.frontmatter.relations !== undefined ? { relations } : {}),
      ...(supersededByOther ? { superseded_by: survivor.filename, lifecycle_at: stateTime(page, now) } : {}),
    },
  };
}

/**
 * The aliases and relations the survivor takes from the merged page. The merged page's title becomes an alias, its
 * relations move to the survivor with their evidence, and a relation that would point at the survivor itself is dropped.
 */
function absorb(
  survivor: WikiPage,
  other: WikiPage,
  renameLinks: (text: string) => string,
): Pick<WikiPage['frontmatter'], 'aliases' | 'relations'> {
  const aliases = unique([
    ...(survivor.frontmatter.aliases ?? []),
    other.frontmatter.title,
    ...(other.frontmatter.aliases ?? []),
  ]).filter(alias => alias !== '' && alias !== survivor.frontmatter.title);
  const moved = (other.frontmatter.relations ?? [])
    .map(relation => ({
      ...relation,
      evidence: renameLinks(relation.evidence),
      to: relation.to === other.filename ? survivor.filename : relation.to,
    }))
    .filter(relation => relation.to !== survivor.filename);
  const kept = (survivor.frontmatter.relations ?? []).filter(relation => relation.to !== other.filename);
  const seen = new Set<string>();
  const relations = [...kept, ...moved].filter(relation => {
    const key = canonical(relation);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { aliases, relations };
}

/**
 * The survivor after a merge: the aliases and relations of the merged page, and under OMC_MEMORY=1 the merged_from names it holds. A quote is added to the survivor's
 * content only when the merged page still holds it, so a relation that is already dead stays dead. A link in an added
 * quote or in moved evidence points at the survivor, and the links it names are added to the survivor's links.
 */
function absorbInto(root: WikiRoot, survivor: WikiPage, other: WikiPage): WikiPage {
  const renameLinks = (text: string): string => text.replace(/\[\[([^\]]+)\]\]/g, (match: string, inner: string) =>
    resolvePageFilename(root, inner.trim()) === other.filename ? `[[${survivor.frontmatter.title}]]` : match);
  const relations = other.frontmatter.relations ?? [];
  const quotes = unique(relations
    .filter(relation => relation.to !== survivor.filename && other.content.includes(relation.evidence))
    .map(relation => renameLinks(relation.evidence)))
    .filter(quote => !survivor.content.includes(quote));
  const absorbed = absorb(survivor, other, renameLinks);
  const movedEvidence = relations
    .filter(relation => relation.to !== other.filename && relation.to !== survivor.filename)
    .map(relation => renameLinks(relation.evidence));
  const linkNames = [...quotes, ...movedEvidence].flatMap(text => extractWikiLinkNames(text));
  const links = unique([...survivor.frontmatter.links, ...linkNames.map(name => resolvePageFilename(root, name))])
    .filter(link => link !== survivor.filename);
  // Under OMC_MEMORY=1 the names an earlier merge took in move with the page, so a chain of merges keeps them.
  const earlier = memorySwitch('memory', process.env) ? (other.frontmatter.merged_from ?? []) : [];
  return {
    ...survivor,
    content: quotes.length === 0 ? survivor.content : `${survivor.content.trimEnd()}\n\n${quotes.join('\n\n')}\n`,
    frontmatter: {
      ...survivor.frontmatter,
      ...absorbed,
      links,
      merged_from: unique([...(survivor.frontmatter.merged_from ?? []), ...earlier, other.filename]),
    },
  };
}

/** The list fields the survivor of a merge is written with, so a raw line of one of them this version cannot carry over refuses the merge. */
const SURVIVOR_LIST_KEYS = ['aliases', 'links', 'merged_from'] as const;

/**
 * The list fields of the merged page that the survivor takes over: its aliases. Its other raw lines, including a merged_from line
 * this version cannot read, stay in its archived bytes, which the merge leaves unchanged.
 */
const MERGED_PAGE_LIST_KEYS = ['aliases'] as const;

/**
 * The reason a page holds a raw line of one of `keys` that this version does not read, or undefined. Such a line stays in
 * extra, and a write that sets its field replaces it.
 */
function unreadableListReason(page: WikiPage, keys: readonly string[]): string | undefined {
  const extra = page.frontmatter.extra ?? [];
  const key = keys.find(name => extra.some(line => new RegExp(`^${name}\\s*:`).test(line)));
  return key === undefined
    ? undefined
    : `${key} line in page is not a list this version reads; write it as ${key}: ["..."] or delete the line`;
}

function merge(
  root: WikiRoot,
  survivorName: string,
  otherName: string,
  expectedRevision: number | undefined,
  requestId: string,
  effects: WikiLifecycleEffect[],
  now: string,
): void {
  if (survivorName === otherName) throw new Error('merge needs two different pages');
  const survivor = loadPage(root, survivorName);
  requireActive(survivor);
  requireRevision(survivor, expectedRevision);
  const other = loadPage(root, otherName);
  requireActive(other);
  assertNotBlacklistedInWiki(root, [survivor.content, other.content]);

  // Check everything that can refuse before the first write. A line this version cannot read is not carried over by a write
  // that sets its field, so a merge whose survivor holds one, or whose merged page holds an unreadable aliases line, is refused.
  const checked: Array<[WikiPage, readonly string[]]> = [[survivor, SURVIVOR_LIST_KEYS], [other, MERGED_PAGE_LIST_KEYS]];
  for (const [page, keys] of checked) {
    const unreadable = unreadableRelationsReason(page) ?? unreadableListReason(page, keys);
    if (unreadable) throw new Error(`${page.filename}: ${unreadable}; merge refused`);
  }
  const wikiDir = ensureWikiDir(root);
  const archiveDir = join(wikiDir, ARCHIVE_DIR);
  const from = join(wikiDir, other.filename);
  const to = join(archiveDir, other.filename);
  if (existsSync(to)) throw new Error(`archive already holds ${other.filename}`);

  for (const page of readAllPages(root)) {
    if (page.filename === other.filename) continue;
    const isSurvivor = page.filename === survivor.filename;
    const redirected = redirectLinks(root, page, other, survivor, now);
    if (!redirected && !isSurvivor) continue;
    const base = redirected ?? page;
    const updated: WikiPage = isSurvivor ? absorbInto(root, base, other) : base;
    writeTracked(root, updated, requestId, 'merge', effects, now);
  }

  // Claims that name the archived page as subject, or as from or to of a relation, name the survivor now: the subject
  // lookup reads the tags of the page the archive removes. A merge that stopped after these writes and before its
  // receipt is not undone for them, because a retry no longer finds them.
  for (const claim of listClaims(root)) {
    const links = CLAIM_LINK_FIELDS.filter(field => claim.frontmatter[field] === other.filename);
    if (links.length === 0) continue;
    const frontmatter = { ...claim.frontmatter };
    const before: ClaimLinks = {};
    for (const field of links) {
      before[field] = other.filename;
      frontmatter[field] = survivor.filename;
    }
    writeClaimUnsafe(root, { frontmatter, text: claim.text });
    effects.push({
      kind: 'claim',
      filename: other.filename,
      claimId: claim.frontmatter.id,
      survivor: survivor.filename,
      before,
      supersededBy: claim.frontmatter.superseded_by ?? [],
    });
  }

  // The archived page keeps its current version in its history, so reads at earlier times still find it.
  mkdirSync(archiveDir, { recursive: true });
  const bytes = readFileSync(from);
  const rows = readHistoryRows(wikiDir, other.filename);
  const revision = other.frontmatter.revision ?? revisionAfterRows(rows);
  appendSnapshotUnsafe(wikiDir, other.filename, {
    revision,
    recordedAt: recordedSince(rows, other.frontmatter.created, other.frontmatter.updated),
    supersededAt: now,
    op: 'merge',
    requestId,
    archived: true,
    bytes,
  });
  renameSync(from, to);
  effects.push({ kind: 'archive', filename: other.filename, sha256: sha256Hex(bytes), revision });
}

/**
 * The claims an undo of a merge writes back: each claim the merge moved, and each claim that replaced one of them. A link
 * that still names the survivor goes back to the page it named; a link already at that page was put back by an undo that
 * stopped after this step, so it is left as it is. A link that names another page was changed by someone else, and the
 * undo refuses. The rest of each record stays as it is.
 */
function claimsToRestore(root: WikiRoot, target: WikiLifecycleReceipt, targetId: string): Claim[] {
  const moved = new Map<string, Extract<WikiLifecycleEffect, { kind: 'claim' }>>();
  for (const effect of target.effects) {
    if (effect.kind !== 'claim') continue;
    const claim = readClaim(root, effect.claimId);
    if (!claim) throw new Error(`claim ${effect.claimId} is gone; undo refused`);
    for (const field of CLAIM_LINK_FIELDS) {
      // A link that already names the page it named before the merge was written back by an undo that stopped later on.
      const current = claim.frontmatter[field];
      if (effect.before[field] !== undefined && current !== effect.survivor && current !== effect.before[field]) {
        throw new Error(`${field} of claim ${effect.claimId} changed since ${targetId}; undo refused`);
      }
    }
    moved.set(effect.claimId, effect);
  }
  // A claim that replaced a moved one carries its links from it, so it goes back with them.
  const all = listClaims(root);
  for (let grew = true; grew; ) {
    grew = false;
    for (const claim of all) {
      const id = claim.frontmatter.id;
      if (moved.has(id)) continue;
      // A replacement that existed before the merge is not part of it, so its links stay as the merge left them.
      const origin = claim.frontmatter.supersedes
        ?.map(replaced => moved.get(replaced))
        .find(effect => effect !== undefined && !effect.supersededBy.includes(id));
      if (origin === undefined) continue;
      moved.set(id, origin);
      grew = true;
    }
  }
  const restored: Claim[] = [];
  for (const [id, effect] of moved) {
    const claim = readClaim(root, id);
    if (!claim) continue;
    const links: ClaimLinks = {};
    for (const field of CLAIM_LINK_FIELDS) {
      const before = effect.before[field];
      if (before !== undefined && claim.frontmatter[field] === effect.survivor) links[field] = before;
    }
    if (Object.keys(links).length > 0) restored.push({ frontmatter: { ...claim.frontmatter, ...links }, text: claim.text });
  }
  return restored;
}

/**
 * True when two versions have the same frontmatter and content. The revision and the update time do not count, nor lifecycle_at
 * when the caller ignores it.
 */
function sameVersion(
  a: Pick<WikiPage, 'frontmatter' | 'content'>,
  b: Pick<WikiPage, 'frontmatter' | 'content'>,
  options: { ignoreLifecycleAt?: boolean } = {},
): boolean {
  const withoutVersion = (page: Pick<WikiPage, 'frontmatter'>) => canonical({
    ...page.frontmatter,
    // The order of the names a page supersedes is not part of its version: a restate or an undo may append a name.
    supersedes: page.frontmatter.supersedes && [...page.frontmatter.supersedes].sort(),
    updated: undefined,
    revision: undefined,
    lifecycle_at: options.ignoreLifecycleAt ? undefined : page.frontmatter.lifecycle_at,
  });
  return withoutVersion(a) === withoutVersion(b) && a.content.trim() === b.content.trim();
}

/**
 * True when a write of the page came after the version an operation left and no undo has taken it back. Such a write is a choice
 * of its own, so undoing the operation must not erase it. A write by undo or restate does not count, nor does a write of the
 * undone request itself. A row without a receipt is a write by hand or by another operation, so it counts.
 */
function hasKeptLaterWrite(root: WikiRoot, targetId: string, filename: string, revisionAfter: number): boolean {
  return readHistoryRows(getWikiDir(root), filename).some(row => {
    // A row is the version a write replaced, so the write that left revision row.revision + 1 is the row's own operation.
    if (row.revision < revisionAfter || row.merged !== undefined) return false;
    if (row.op === 'undo' || row.op === 'restate' || row.requestId === targetId) return false;
    if (row.requestId === undefined) return true;
    return readReceipt(root, row.requestId)?.undoneBy === undefined;
  });
}

/**
 * True when a page file still holds the version a write or create left: its exact bytes, or that version again with only its
 * revision and update time changed (a later write or an undo stores the revision and sets the update time). The stored version
 * must have the bytes the operation left, so a change made by hand before the next write is not taken for it. A kept later write
 * of the page counts against it, even when its text is the same.
 */
function holdsLeftVersion(root: WikiRoot, targetId: string, filename: string, current: Buffer, left: { revisionAfter: number; sha256After: string }): boolean {
  if (sha256Hex(current) === left.sha256After) return true;
  if (hasKeptLaterWrite(root, targetId, filename, left.revisionAfter)) return false;
  const wikiDir = getWikiDir(root);
  const stored = readSnapshotBytes(wikiDir, filename, left.revisionAfter);
  if (!stored || sha256Hex(stored) !== left.sha256After) return false;
  const now = parseFrontmatter(current.toString('utf-8'));
  const then = parseFrontmatter(stored.toString('utf-8'));
  if (now === null || then === null) return false;
  if (sameVersion(now, then)) return true;
  // An undo stamps lifecycle_at on the version it writes back when the state it reverts differs. After such an undo the version
  // left is still the one the page holds, bar that stamp.
  const rows = readHistoryRows(wikiDir, filename);
  return rows[rows.length - 1]?.op === 'undo' && sameVersion(now, then, { ignoreLifecycleAt: true });
}

/**
 * True when a page file holds the version an undo restores, bar its update time and lifecycle_at: the write of that step is done.
 * A page that holds anything else was changed after the step, by hand or by another write.
 */
function holdsRestoredVersion(wikiDir: string, filename: string, current: Buffer, revision: number): boolean {
  const restored = readSnapshotBytes(wikiDir, filename, revision);
  if (!restored) return false;
  const now = parseFrontmatter(current.toString('utf-8'));
  const then = parseFrontmatter(restored.toString('utf-8'));
  return now !== null && then !== null && sameVersion(now, then, { ignoreLifecycleAt: true });
}

/** The last history row of a page when this undo request wrote it, or undefined. */
function undoRowOf(wikiDir: string, filename: string, undoRequestId: string): HistoryRow | undefined {
  const rows = readHistoryRows(wikiDir, filename);
  const last = rows[rows.length - 1];
  return last?.op === 'undo' && last.requestId === undoRequestId ? last : undefined;
}

/**
 * The request id of a restate of the page made after the restate `targetId` and not undone, or undefined. Such a restate
 * replaced the state the target set, so undoing the target would put back a state that is no longer the latest.
 */
function laterRestateOf(root: WikiRoot, filename: string, targetId: string): string | undefined {
  const rows = readHistoryRows(getWikiDir(root), filename);
  const own = rows.find(row => row.op === 'restate' && row.requestId === targetId);
  if (own === undefined) return undefined;
  for (const row of rows) {
    if (row.op !== 'restate' || row.requestId === undefined || row.requestId === targetId || row.revision <= own.revision) continue;
    // A restate of another page that moved its link onto this page wrote this page too; its receipt names only the other page.
    const receipt = readReceipt(root, row.requestId);
    if (receipt?.action === 'restate' && receipt.undoneBy === undefined
      && receipt.effects.some(effect => effect.kind === 'write' && effect.filename === filename)) {
      return row.requestId;
    }
  }
  return undefined;
}

/** Undo of a restate: the earlier state goes onto the page as it is now, so a later text update does not block it. */
function undoRestate(
  root: WikiRoot,
  target: WikiLifecycleReceipt,
  request: Extract<WikiLifecycleInput, { action: 'restate' }>,
  undoRequestId: string,
  now: string,
): void {
  const [effect] = target.effects;
  const before = effect?.kind === 'write' ? versionBefore(root, effect) : null;
  const state = before === null ? null : pageStateOf(before);
  if (before === null || state === null) throw new Error(`the state before ${target.requestId} cannot be read; undo refused`);
  const page = loadPage(root, before.filename);
  const later = laterRestateOf(root, page.filename, target.requestId);
  if (later !== undefined) throw new Error(`${page.filename} was restated by ${later} after ${target.requestId}; undo refused`);
  const current = canonical(pageStateOf(page));
  // An undo that stopped after it wrote the page has the state before the request and an undo as its last write. A repeat with
  // another request id finishes it: the page is not written again; only the back links and the receipt are.
  const done = current === canonical(state) && lastOpOf(root, page.filename) === 'undo';
  if (!done) {
    if (current !== canonical(request.state)) throw new Error(`${page.filename} changed since ${target.requestId}; undo refused`);
    if (state.kind === 'active') assertNotBlacklistedInWiki(root, [serializePage(page)]);
    writePageUnsafe(root, withState(page, state, now, before.frontmatter.lifecycle_reason), { op: 'undo', requestId: undoRequestId, at: now });
  }
  moveBacklink(root, page.filename, request.state.by, state.by, undoRequestId, now, 'undo');
  writeReceipt(root, { ...target, undoneBy: undoRequestId });
}

/** Revert the effects of an earlier operation. Refuses when a page changed since that operation. */
function undo(root: WikiRoot, targetId: string, undoRequestId: string, now: string): void {
  const target = readReceipt(root, targetId);
  if (!target) throw new Error(`no receipt for ${targetId}`);
  // undoneBy is the last write of an undo, after every step. When it names this request, the steps are done and only the
  // undo's receipt is missing (the caller writes it): a retry returns without running them again.
  if (target.undoneBy === undoRequestId) return;
  if (target.action === 'undo') throw new Error('an undo cannot be undone');
  if (target.undoneBy) throw new Error(`${targetId} was already undone by ${target.undoneBy}`);
  if (target.request.action === 'restate') {
    undoRestate(root, target, target.request, undoRequestId, now);
    return;
  }

  // Check every effect before the first change, so a refusal on a later effect leaves the wiki as it was.
  // An I/O error while the steps run is not rolled back.
  const wikiDir = getWikiDir(root);
  // Preflight: a blacklisted text among the restored bytes refuses the undo before any effect is applied.
  for (const effect of target.effects) {
    if (effect.kind === 'archive') {
      const archived = join(wikiDir, ARCHIVE_DIR, effect.filename);
      if (existsSync(archived)) assertNotBlacklistedInWiki(root, [readFileSync(archived, 'utf-8')]);
    } else if (effect.kind === 'write') {
      const bytes = readSnapshotBytes(wikiDir, effect.filename, effect.revisionBefore);
      if (bytes) assertNotBlacklistedInWiki(root, [bytes.toString('utf-8')]);
    }
  }
  const steps: Array<() => void> = [];
  for (const claim of claimsToRestore(root, target, targetId)) {
    steps.push(() => writeClaimUnsafe(root, claim));
  }
  for (const effect of [...target.effects].reverse()) {
    if (effect.kind === 'claim') continue;
    if (effect.kind === 'archive') {
      const archived = join(wikiDir, ARCHIVE_DIR, effect.filename);
      const restored = join(wikiDir, effect.filename);
      const archivedBytes = existsSync(archived) ? readFileSync(archived) : null;
      const restoredExists = existsSync(restored);
      // An undo that stopped after it moved the page back has removed the archive file; the stored version holds its bytes.
      const bytes = archivedBytes ?? (restoredExists ? readSnapshotBytes(wikiDir, effect.filename, effect.revision) : null);
      if (!bytes || sha256Hex(bytes) !== effect.sha256) {
        throw new Error(`${effect.filename} in the archive changed since ${targetId}; undo refused`);
      }
      const page = parseFrontmatter(bytes.toString('utf-8'));
      if (!page) throw new Error(`${effect.filename} in the archive cannot be read; undo refused`);
      if (restoredExists) {
        // An undo that stopped after it wrote the page back finds the same content here; another page of that name is a refusal.
        const current = readPage(root, effect.filename);
        if (!current || !sameVersion(current, page)) {
          throw new Error(`a page named ${effect.filename} exists; undo refused`);
        }
      }
      // The page comes back as a new version, recorded now. Its archive row is unmarked only once the page is back.
      steps.push(() => {
        if (!restoredExists) {
          writePageUnsafe(root, {
            filename: effect.filename,
            frontmatter: { ...page.frontmatter, updated: now },
            content: page.content,
          }, { op: 'undo', requestId: undoRequestId });
        }
        if (archivedBytes) unlinkSync(archived);
        unarchiveHistoryUnsafe(wikiDir, effect.filename, targetId, effect.revision);
      });
      continue;
    }

    const filename = effect.filename;
    const current = join(wikiDir, filename);
    const present = existsSync(current);
    // An undo that stopped after this step left its own history row as the last one. A page that holds the version this step
    // restores was written, so the step is done. A page that holds another version was not written yet, or was changed by hand:
    // the checks below tell the two apart.
    const undoRow = undoRowOf(wikiDir, filename, undoRequestId);
    if (undoRow) {
      const done = effect.kind === 'create' ? !present : present && holdsRestoredVersion(wikiDir, filename, readFileSync(current), effect.revisionBefore);
      if (done) continue;
    }
    if (!present || !holdsLeftVersion(root, targetId, filename, readFileSync(current), effect)) {
      throw new Error(`${filename} changed since ${targetId}; undo refused`);
    }
    if (effect.kind === 'create') {
      const created = readPage(root, filename);
      if (!created) throw new Error(`${filename} cannot be read; undo refused`);
      // The page is kept in the history as it stood until this undo, so a read between the operation and the undo still
      // finds it. Versions a name kept from an earlier page stay.
      steps.push(() => {
        const rows = readHistoryRows(wikiDir, filename);
        appendSnapshotUnsafe(wikiDir, filename, {
          revision: created.frontmatter.revision ?? revisionAfterRows(rows),
          recordedAt: recordedSince(rows, created.frontmatter.created, created.frontmatter.updated),
          supersededAt: now,
          op: 'undo',
          requestId: undoRequestId,
          bytes: readFileSync(current),
        });
        unlinkSync(current);
      });
      continue;
    }
    const bytes = readSnapshotBytes(wikiDir, filename, effect.revisionBefore);
    if (!bytes) throw new Error(`stored version ${effect.revisionBefore} of ${filename} is gone; undo refused`);
    const restored = parseFrontmatter(bytes.toString('utf-8'));
    if (!restored) throw new Error(`stored version ${effect.revisionBefore} of ${filename} cannot be read; undo refused`);
    // A state the undo turns back is a change too: it is stamped, so it wins over the state it reverts on every device.
    const reverted = loadPage(root, filename);
    if (STATE_KEYS.some(key => canonical(reverted.frontmatter[key]) !== canonical(restored.frontmatter[key]))) {
      restored.frontmatter.lifecycle_at = stateTime(reverted, now);
    }
    // A new version: the version it replaces stays in the history, and the revision goes on rising.
    steps.push(() => writePageUnsafe(root, { filename, ...restored }, { op: 'undo', requestId: undoRequestId, at: now }));
  }
  for (const step of steps) step();
  writeReceipt(root, { ...target, undoneBy: undoRequestId });
}

/**
 * Run one lifecycle operation under the wiki lock and return its receipt.
 * A request id used before returns the stored receipt when the request is the same.
 */
export function runWikiLifecycle(root: WikiRoot, input: WikiLifecycleInput): WikiLifecycleReceipt {
  if (!historyEnabled()) throw new Error('wiki lifecycle needs OMC_WIKI_HISTORY=1');
  const request = normalizeRequest(input);
  return withWikiLock(root, () => {
    const stored = readReceipt(root, request.requestId);
    if (stored) {
      if (canonical(stored.request) !== canonical(request)) {
        throw new Error(`requestId ${request.requestId} was already used for a different request`);
      }
      return stored;
    }

    const effects: WikiLifecycleEffect[] = [];
    switch (request.action) {
      case 'correct':
        correct(root, request, request.requestId, effects);
        break;
      case 'edit':
        edit(root, request, request.requestId, effects);
        break;
      case 'withdraw':
        withdraw(root, request, request.requestId, effects);
        break;
      case 'supersede':
        supersede(root, request, request.requestId, effects);
        break;
      case 'restate':
        restate(root, request, request.requestId, effects);
        break;
      case 'merge':
        merge(root, request.page, request.other, request.expectedRevision, request.requestId, effects, eventNow(request));
        break;
      case 'undo':
        undo(root, request.target, request.requestId, eventNow(request));
        break;
    }

    const receipt: WikiLifecycleReceipt = {
      requestId: request.requestId,
      action: request.action,
      request,
      recordedAt: eventNow(request),
      effects,
      ...(request.action === 'undo' ? { target: request.target } : {}),
    };
    writeReceipt(root, receipt);
    updateIndexUnsafe(root);
    appendLogUnsafe(root, {
      timestamp: receipt.recordedAt,
      operation: 'lifecycle',
      pagesAffected: unique(effects.map(effect => effect.filename)),
      summary: `${request.action} (${request.requestId}): ${request.reason}`,
    });
    return receipt;
  });
}
