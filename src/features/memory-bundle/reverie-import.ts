/**
 * Imports a reverie memory database into the global library (`omc memory import --from reverie --file <db> --global`).
 *
 * The database is read only (readReverieDb) and mapped by mapReverieSnapshot. Its pages are compared with the library, and a preview
 * writes nothing. With `apply`, a page is written only when it is new, or when it is unchanged by hand and its source changed. A page
 * changed by hand is never overwritten, and a name held by another page is left alone. An imported page is found by its reverie id and
 * creation time in `imported_from`, never by its file name. Every write is checked against the library's memory guard blacklist, and
 * a page is read again under the wiki lock before it is written.
 *
 * The state of a page (active, withdrawn or superseded) is decided by nextState from three things: what the database says, the state the
 * page has now, and the state the import itself last set, kept in the journal. The import only ever sets a state with a `restate`
 * request; it never undoes anything. A state change is kept in the journal as the pending request until it is complete, so an
 * interrupted run resumes it under the same request id.
 *
 * The import journal `global-memory/state/memory-import/reverie.json` keeps, for each database path, the key, source digest, page and
 * `accessed_at` of every imported entry; and, for every entry, the state the import last set. A row that is still in the database, but was
 * excluded by a tag, skipped by the reader or left out by the mapping, keeps its page and its journal entry (held). Pages are written in
 * batches under the wiki lock with the wiki write functions; states are set one at a time through runWikiLifecycle.
 *
 * A row that is the copy of a page of this library (its id is the `ownRowId` of the page, as the OMC export gives it) is not imported, so
 * no second page is made. The row is reported as a conflict when it changed in the reverie database since the export wrote it. A row the
 * export wrote that still holds what it wrote did not change in reverie, so its source is not compared with the page's.
 *
 * A new page takes the owner's origin with `asOwner` only when the preview listed its text (`shown`), and the origin of a page is kept by
 * every later import. With `approve`, the pages written with the sums in `shown` are approved in one write of the approvals file, after the
 * states are set, and only those whose state is the one the database gives. Without `approve` a page gets no new approval; a page approved before
 * keeps it when the run changes only its states or links (see the end of this comment).
 *
 * The links of the database (memory edges and legacy fact links) are relations of their source page, with the source `reverie` and no
 * quote, since the database has none. They are written after every page of the run, and only on pages this run keeps in sync or that left the database. A
 * link is kept only while the database holds it: a link that is gone is removed, and a relation with any other source is never touched.
 * A kind that is not a relation name (for example one with a space, or RELATED_TO) is not linked; it stays in `imported_from.edges` and
 * is counted in `links.notLinked.unknownKind`. An entry that left the database loses the links of the database; its other links stay.
 * Relations are library fields, so they do not change the digest of the imported text. A page approved before the run keeps its approval
 * when the run changes its states or links and nothing else: the approval names the bytes, so it is given to the bytes the run leaves.
 * That needs the text the approval names to be the one it had, without the links and replacement in imported_from, and the approval to still
 * name the bytes it had before the run, checked under the lock
 * of the approvals file, so an approval revoked during the run does not come back. A superseded page keeps its approval the same way.
 * A page changed by hand is not linked, and gets no approval from a link.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { memoryEgress } from '../../lib/external-policy.js';
import { assertNotBlacklistedInWiki } from '../../lib/memory-guard/blacklist.js';
import { historyEnabled } from '../../hooks/wiki/history.js';
import {
  canonical,
  type PageState,
  pageStateOf,
  readReceipt,
  restateRowOf,
  runWikiLifecycle,
  type WikiLifecycleInput,
} from '../../hooks/wiki/lifecycle.js';
import { globalWikiDir, refreshGlobalIndex, refreshIndex } from '../../hooks/wiki/memory-index.js';
import { REVERIE_SOURCE, relationNameOf, unreadableRelationsReason } from '../../hooks/wiki/relations.js';
import {
  appendLogUnsafe,
  type GlobalWiki,
  getWikiDir,
  isActivePage,
  isPageFilename,
  listPages,
  readAllPages,
  readPage,
  serializePage,
  updateIndexUnsafe,
  withWikiLock,
  writePageUnsafe,
} from '../../hooks/wiki/storage.js';
import type { WikiImportedFrom, WikiPage, WikiPageFrontmatter, WikiRelation } from '../../hooks/wiki/types.js';
import {
  ApprovalError,
  approveGlobalEntries,
  approvedHashesUnder,
  type EntryApproval,
  type GlobalApprovalMove,
  GLOBAL_STORAGE_KEY,
  moveGlobalApprovals,
} from '../memory/approvals.js';
import { globalWikiOf } from '../memory/global.js';
import { listProjects } from '../memory/projects.js';
import { memoryWriteRefusal } from '../memory/write-gate.js';
import { maskValue } from './collect.js';
import { importText, normalizedDigest } from './imported.js';
import { readReverieDb, type ReverieSnapshot, type ReverieSupersession, rowKey, stableKey, toUtcIso } from './reverie-db.js';
import { mapReverieSnapshot, type ReverieJournalEntry, type ReverieMapping } from './reverie-map.js';
import { nextState, type SourceState, type StateInput, type StateStep } from './reverie-state.js';

/** Items (pages and journal entries) handled under one wiki lock; the journal is saved after each batch. */
export const REVERIE_IMPORT_BATCH_ITEMS = 50;

/**
 * Frontmatter fields the library writes itself: lifecycle operations, the write guard and the links. They are left out of the digest that
 * tells an unchanged page from one changed by hand, and an update keeps them from the stored page.
 */
const LIBRARY_FIELDS = [
  'revision', 'lifecycle', 'lifecycle_at', 'lifecycle_reason', 'superseded_by', 'supersedes', 'valid_until', 'conflicted', 'conflict_with',
  'relations',
] as const;
const WITHDRAW_REASON = 'no longer in the reverie database';
const SUPERSEDE_REASON = 'replaced in the reverie database';
const RESTORE_REASON = 'the entry is in the reverie database again';
const REPLACED_BY_EXCLUDED_REASON = 'its replacing fact is excluded by tag; this entry keeps the state it has';
/** The presence reason of a row that an excluded tag leaves out. */
const EXCLUDED_BY_TAG = 'excluded by tag';
const BLACKLIST_REFUSAL = 'refused: the memory guard blacklist matches the text';
const HISTORY_REASON = 'withdrawals, restores, replacements and updates need OMC_WIKI_HISTORY=1; nothing was written';
const EMBED_WARNING = 'the index build sends page text to the embedding service at OMC_EMBED_URL, including the entries with a secret';
/** The source table of each layer of a page. */
const LAYER_OF_TABLE: Record<string, string> = { facts: 'fact', episodes: 'episode', entities: 'entity' };
/** Digest characters of the row id the export gives an OMC page. */
const OWN_ID_DIGEST_CHARS = 32;
/** Omission fields that name a whole row of a link or a mention: the row is not carried over. */
const ROW_FIELDS: readonly string[] = ['memory_id', 'entity_id', 'src_id', 'fact_id'];

export type ReverieAction =
  | 'create'
  | 'update'
  | 'unchanged'
  | 'changed-by-hand'
  | 'conflict'
  | 'name-taken'
  | 'removed-in-omc'
  | 'withdraw'
  | 'refused'
  | 'held'
  | 'restore'
  | 'kept-by-user';

export interface ReverieImportItem {
  /** The source id of the entry, or the start of its key when the page is gone. Never the page name, which can come from the text. */
  id: string;
  action: ReverieAction;
  reason: string;
}

/** A page this run writes: its file name and the sha256 of the bytes it is written with. A sum marked `held` is written but not approved. */
export interface ReverieSum {
  filename: string;
  sha256: string;
  /** Set when this run does not approve the page: its state is not the one the database gives, or an excluded tag leaves out its replacing entry. */
  held?: boolean;
}

export interface ReverieReplacementReport {
  /** Replacements written by this run. */
  applied: number;
  /** Replacements the library already holds. */
  alreadyDone: number;
  /** Replacements that are not done yet and can be applied (a preview lists them; an apply writes them). */
  ready: number;
  blocked: Array<{ from: string; reason: string }>;
}

export interface ReverieImportOptions {
  /** The project whose blacklist and off-record state apply to the writes. */
  projectRoot: string;
  /** The reverie database. It is read only. */
  dbPath: string;
  /** Write the library. Without it nothing is written. */
  apply: boolean;
  /** Compare the library with the database after the run (after the writes when `apply` is set). */
  verify: boolean;
  /** Entries with one of these tags are left out. */
  excludeTags?: string[];
  env?: NodeJS.ProcessEnv;
  /** Test seams: the reader, the off-record check, the batch size and a hook after each batch. */
  read?: (path: string) => ReverieSnapshot;
  refusal?: () => string | null;
  batchItems?: number;
  afterBatch?: (batch: number) => void;
  /** The journal file; defaults to global-memory/state/memory-import/reverie.json beside the global library. */
  journalFile?: string;
  /** Give each new page the owner's origin instead of `imported`. Pages that already exist keep their origin. */
  asOwner?: boolean;
  /** The sums the preview showed. With `asOwner`, a new page takes the owner's origin only when its text has the sum listed under its name; without this list, every new page does. */
  shown?: ReverieSum[];
  /** Approve the pages this run writes. A page is approved only when it is written with the sum listed in `shown` and its state is the one the database gives. */
  approve?: boolean;
}

export interface ReverieImportReport {
  applied: boolean;
  items: ReverieImportItem[];
  /** Pages written by this run (new pages and changed sources). */
  written: number;
  /** Entries whose only change is in the journal (for example `accessed_at`). */
  journalOnly: number;
  replacements: ReverieReplacementReport;
  /** Source rows the mapping left out, with their reasons in the mapping. */
  omitted: number;
  /** Source ids of the entries whose text contains a secret. The values are not reported. */
  secretIds: string[];
  warnings: string[];
  /** Set when the index or vectors could not be refreshed. The import is kept. */
  indexError: string | null;
  /** Differences still left after the run, with --verify. Null when verify was not asked. */
  verifyDiffs: string[] | null;
  /** Whole source rows and replacements that were not carried over. The caller counts them as differences. */
  dropped: Array<{ table: string; id: string | null; reason: string }>;
  /** Pages left unchanged because their row is excluded by a tag or cannot be read, and replacements whose replacing fact is excluded. */
  held: Array<{ id: string; reason: string }>;
  /** Errors raised while writing: a page, a state or a replacement that the library refused. */
  failures: Array<{ id: string; action: string; reason: string }>;
  /** The pages this run writes with the sha256 of each: what the preview shows for --approve. A sum marked `held` is not approved by this run. */
  sums: ReverieSum[];
  /** Pages this run approved with --approve: the pages written with the sums in `shown`. */
  approved: number;
  /** Approvals given to the bytes this run left for pages whose states or links it changed, not their imported text. */
  approvalsKept: number;
  /** True when this run updates a page or sets a state, or finishes an interrupted state change: each of those needs OMC_WIKI_HISTORY=1. */
  historyRequired: boolean;
  /** The links of the database and what became of each. `source` equals `linked` plus every count in `notLinked`. */
  links: ReverieLinkReport;
}

/** The links of the database: memory edges and legacy fact links. Every link is counted once, as linked or as one reason it is not. */
export interface ReverieLinkReport {
  /** Links in the database. */
  source: number;
  /** Links that hold after the run: written now, or already there. */
  linked: number;
  /** Links written by this run. */
  created: number;
  /** Reverie relations of this run's pages that the database no longer names; removed by this run. */
  removed: number;
  notLinked: {
    /** One end is not an entry of the database's import: it is missing, excluded by a tag, or left out by the mapping. */
    missingEnd: number;
    /** The link runs from an entry to itself. */
    selfLink: number;
    /** The kind is not a relation name; the kind stays in imported_from.edges. */
    unknownKind: number;
    /** One end is a page this run does not keep in sync: changed by hand, in conflict, or refused. */
    notSynced: number;
    /** The same kind from and to an entry is listed again. */
    duplicate: number;
    /** The page that holds the link could not be written. */
    failed: number;
  };
}

/** A page this run wrote: its content sum as the preview shows it, and the digest of its imported text, which tells a change made since. */
interface WrittenPage {
  filename: string;
  sha256: string;
  digest: string;
}

/** What a batch of writes did: the counts for the report, and each page written. */
interface WriteCounts {
  written: number;
  journalOnly: number;
  files: WrittenPage[];
}

/** The state change the import has started and not yet seen finished. It is kept in the journal until it is complete. */
export type Pending = { key: string; request: Extract<WikiLifecycleInput, { action: 'restate' }> };

/** The import journal: the entries of each database path, the state the import last set for each entry, and the pending change. */
export type Journal = {
  databases: Record<string, Record<string, ReverieJournalEntry>>;
  states: Record<string, PageState>;
  pending: Pending | null;
};

interface PlanItem {
  id: string;
  key: string;
  action: ReverieAction;
  reason: string;
  /** The page name the mapping gives; null for an entry that is not in the mapping. */
  mapped: string | null;
  /** The stored page of the entry, or null when no page holds it. */
  current: WikiPage | null;
  /** The file of the page after the run: the stored file, or the mapped name for a create. */
  file: string | null;
  /** The page the mapping gives for a create or an update. Its stored state is added when it is written. */
  page: WikiPage | null;
  /** The journal entry after the run, for create, update and unchanged. */
  journal: ReverieJournalEntry | null;
  /** True when the journal does not hold `journal` yet. */
  journalChanged: boolean;
  secret: boolean;
  /** Where the entry stands in the database: active, replaced by another entry, held, or absent. */
  source: SourceState;
  /** The state the import last set for the page. */
  base: PageState;
  /** The one state step the import takes for the page. */
  step: StateStep;
  /** The error of the state step, or null when it did not fail. */
  stateError: string | null;
}

interface PlanReplacement {
  fromId: string;
  toId: string;
  from: string;
  to: string;
  done: boolean;
  blocked: string | null;
}

interface Plan {
  items: PlanItem[];
  replacements: PlanReplacement[];
}

interface JournalStore {
  file: string;
  pathKey: string;
  data: Journal;
}

/** The source rows of the database, as the run sees them before the tags and the mapping leave any out. */
interface Presence {
  /** Source rows by layer and id, with the reason each is still in the database and was not imported this run. */
  rows: Map<string, string>;
  /** Layers with a row that has no id: every withdrawal of that layer is held. */
  tables: Map<string, string>;
}

interface PlanInput {
  mapping: ReverieMapping;
  library: WikiPage[];
  names: ReadonlySet<string>;
  entries: Record<string, ReverieJournalEntry>;
  /** The state the import last set for each entry, by entry key. */
  states: Record<string, PageState>;
  /** Whether the database holds any row. An empty database withdraws nothing. */
  removals: boolean;
  presence: Presence;
  /** Every replacement in the database, including those whose target the mapping leaves out. */
  supersessions: ReverieSupersession[];
  /** Whether a new page takes the owner's origin instead of `imported`, judged from the page as it would be written. */
  asOwner: (page: WikiPage) => boolean;
  /** The export records of the database: whether each row the OMC export wrote still holds its digest. */
  exportRecords: ReadonlyMap<string, boolean>;
  /** The pages of the registered projects: the export writes rows for them too. Read only for a copy of an export. */
  projectPages: readonly WikiPage[];
}

/** A page the user wrote, in this library or in a registered project, that the export gives a row. */
interface OwnPage {
  readonly filename: string;
  readonly place: 'this library' | 'a registered project';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function revisionOf(page: WikiPage): number {
  return page.frontmatter.revision ?? 1;
}

/** A request id that is the same for the same step of the same entry, and changes when the page changes. */
function requestIdOf(step: string, ...parts: Array<string | number>): string {
  return `reverie-${normalizedDigest([step, ...parts.map(String)].join('\n')).slice(0, 24)}`;
}

/**
 * The row id of a page the user wrote in OMC: a digest of its file name and creation time, so it is the same on every run and on every
 * machine. The export gives the row of the page this id.
 */
export function ownRowId(page: WikiPage): string {
  const created = toUtcIso(page.frontmatter.created) ?? page.frontmatter.created;
  const digest = createHash('sha256').update(`${page.filename}\n${created}`).digest('hex');
  return `omc-${digest.slice(0, OWN_ID_DIGEST_CHARS)}`;
}

/** The key of a stored page that was imported from reverie: its layer, id and creation time. Null for any other page. */
export function identityOf(page: WikiPage): string | null {
  const from = page.frontmatter.imported_from;
  if (from?.system !== 'reverie' || from.created_at === undefined) return null;
  const layer = from.layer;
  if (layer !== 'fact' && layer !== 'episode' && layer !== 'entity') return null;
  return stableKey(layer, from.id, from.created_at);
}

/** The fields of imported_from that links and replacements write. An approval does not name them. */
type LinkField = 'edges' | 'superseded_by' | 'source_digest';

/**
 * The digest of a stored page as the import wrote it: the library's own fields are left out, so the digest is the imported text only. The
 * page digest is left out too: it is the digest this one is written as.
 */
function ownDigest(page: WikiPage): string {
  return textDigest(page, []);
}

/**
 * The digest an approval names: the imported text without the links and the replacement in imported_from. A state or link change writes
 * those and nothing else, so the approval of a page is given to the bytes such a change leaves (see keepApprovals).
 */
function approvalDigest(page: WikiPage): string {
  return textDigest(page, ['edges', 'superseded_by', 'source_digest']);
}

/** The digest of a page without the library's own fields, the page digest and the given fields of imported_from. */
function textDigest(page: WikiPage, ignored: readonly LinkField[]): string {
  const frontmatter: WikiPageFrontmatter = { ...page.frontmatter };
  for (const field of LIBRARY_FIELDS) delete frontmatter[field];
  // The origin is the one the import wrote. `--as-owner` and a later import change it, and that is not an edit of the text.
  if (frontmatter.origin !== undefined) frontmatter.origin = 'imported';
  if (frontmatter.imported_from !== undefined) {
    const imported: WikiImportedFrom = { ...frontmatter.imported_from };
    delete imported.page_digest;
    for (const field of ignored) delete imported[field];
    frontmatter.imported_from = imported;
  }
  return normalizedDigest(serializePage({ filename: page.filename, frontmatter, content: page.content }));
}

export function changedByHand(page: WikiPage): boolean {
  const digest = page.frontmatter.imported_from?.page_digest;
  return digest === undefined || digest !== ownDigest(page);
}

/**
 * The mapped page with the library's own fields of the stored page, so an update does not undo a replacement or a withdrawal. The origin
 * is the stored one: an update does not restore `imported` over the owner's origin.
 */
function withStoredState(page: WikiPage, stored: WikiPage): WikiPage {
  const fm = stored.frontmatter;
  const frontmatter: WikiPageFrontmatter = {
    ...page.frontmatter,
    origin: fm.origin ?? page.frontmatter.origin,
    lifecycle: fm.lifecycle,
    lifecycle_at: fm.lifecycle_at,
    lifecycle_reason: fm.lifecycle_reason,
    superseded_by: fm.superseded_by,
    supersedes: fm.supersedes,
    valid_until: fm.valid_until,
    conflicted: fm.conflicted,
    conflict_with: fm.conflict_with,
    relations: fm.relations,
  };
  for (const field of LIBRARY_FIELDS) {
    if (frontmatter[field] === undefined) delete frontmatter[field];
  }
  return { filename: stored.filename, frontmatter, content: page.content };
}

/** The text a page carries: what the memory guard blacklist and the secret check read. */
function pageTexts(page: WikiPage): string[] {
  const fm = page.frontmatter;
  const from = fm.imported_from;
  return [
    fm.title, page.content, ...fm.tags, ...(fm.about ?? []), ...fm.sources, ...(fm.aliases ?? []), from?.source ?? '', from?.subtype ?? '',
  ].filter((text) => text !== '');
}

function secretOf(page: WikiPage): boolean {
  return pageTexts(page).some((text) => String(maskValue(text)) !== text);
}

function sameEntry(a: ReverieJournalEntry | undefined, b: ReverieJournalEntry): boolean {
  return a !== undefined && a.key === b.key && a.sourceDigest === b.sourceDigest && a.page === b.page && a.accessedAt === b.accessedAt;
}

/** The reason an entry's row is still in the database and is held, or undefined when the row is not in the database. */
function heldBy(presence: Presence, page: WikiPage): string | undefined {
  const from = page.frontmatter.imported_from;
  if (from === undefined) return undefined;
  return presence.rows.get(rowKey(from.layer, from.id)) ?? presence.tables.get(from.layer);
}

function baseItem(id: string, key: string, mapped: string | null): PlanItem {
  return {
    id,
    key,
    action: 'unchanged',
    reason: '',
    mapped,
    current: null,
    file: null,
    page: null,
    journal: null,
    journalChanged: false,
    secret: false,
    source: { kind: 'active' },
    base: { kind: 'active' },
    step: { kind: 'keep' },
    stateError: null,
  };
}

/** The reverie id of the page that `current` names as its replacement, when that page is a reverie fact; null otherwise. */
function pointedIdOf(current: WikiPage | null, find: (filename: string) => WikiPage | null): string | null {
  const by = current?.frontmatter.superseded_by;
  const replacement = by === undefined ? null : find(by);
  const from = replacement?.frontmatter.imported_from;
  return from?.system === 'reverie' && from.layer === 'fact' ? from.id : null;
}

/** The input of the state step of an item, for the page as it is now. A create has no stored page yet, so it is active. */
function stateInputOf(item: PlanItem, current: WikiPage | null, find: (filename: string) => WikiPage | null): StateInput {
  return {
    source: item.source,
    page: current === null ? { kind: 'active' } : pageStateOf(current),
    pointedId: pointedIdOf(current, find),
    base: item.base,
    textChanged: current !== null && changedByHand(current),
  };
}

/** The report rows of an item: its state row, then its content row unless that is unchanged or repeats the state row. */
function rowsOf(item: PlanItem): ReverieImportItem[] {
  const state = stateRowOf(item);
  const rows: ReverieImportItem[] = [];
  if (state !== null) rows.push({ id: item.id, ...state });
  if (item.action !== 'unchanged' && item.action !== state?.action) rows.push({ id: item.id, action: item.action, reason: item.reason });
  return rows;
}

/** The report row of the state step of an item. A replacement has none: its row is in the replacements. */
function stateRowOf(item: PlanItem): { action: ReverieAction; reason: string } | null {
  if (item.source.kind === 'replaced') return null;
  if (item.stateError !== null) return { action: 'refused', reason: item.stateError };
  const { step } = item;
  switch (step.kind) {
    case 'keep':
      return null;
    case 'held':
      return { action: 'held', reason: step.reason };
    case 'user':
      return { action: 'kept-by-user', reason: step.reason };
    case 'blocked':
      return { action: 'conflict', reason: step.reason };
    case 'set':
      if (step.state.kind === 'active') return { action: 'restore', reason: RESTORE_REASON };
      return step.state.kind === 'withdrawn' ? { action: 'withdraw', reason: WITHDRAW_REASON } : null;
  }
}

/** The page with the owner's origin: what `--as-owner` writes for a new page. */
function asOwnerPage(page: WikiPage): WikiPage {
  return { ...page, frontmatter: { ...page.frontmatter, origin: 'owner' } };
}

/**
 * The item of a row that is the copy of a page of this library. The row is not imported, so no second page is made for it. It is a
 * conflict when it changed in the reverie database since the export wrote it, or when the export did not record it.
 */
function ownCopyItem(
  item: PlanItem,
  from: WikiImportedFrom,
  own: OwnPage,
  exportRecords: ReadonlyMap<string, boolean>,
): PlanItem {
  const recorded = exportRecords.get(rowKey(from.layer, from.id));
  if (recorded === true) return { ...item, action: 'unchanged', reason: `the page ${own.filename} of ${own.place} holds the row` };
  const reason = recorded === false
    ? `the row is the copy of the page ${own.filename} of ${own.place} and changed in the reverie database; the page is kept and the row is not imported`
    : `the row is the copy of the page ${own.filename} of ${own.place}, and the export did not record it, so a change cannot be ruled out; the row is not imported`;
  return { ...item, action: 'conflict', reason };
}

/** Plans the writes, states and replacements without touching the files. */
function planImport({
  mapping,
  library,
  names,
  entries,
  states,
  removals,
  presence,
  supersessions,
  asOwner,
  exportRecords,
  projectPages,
}: PlanInput): Plan {
  const pages = new Map<string, WikiPage>(library.map((page) => [page.filename, page]));
  const find = (filename: string): WikiPage | null => pages.get(filename) ?? null;
  const stored = new Map<string, WikiPage[]>();
  for (const page of library) {
    const key = identityOf(page);
    if (key !== null) stored.set(key, [...(stored.get(key) ?? []), page]);
  }
  // The pages the user wrote in this library or in a registered project, by the row id the export gives them: a row with one of these ids
  // is their copy.
  const ownPages = new Map<string, OwnPage>(
    [
      ...library.map((page) => ({ page, place: 'this library' as const })),
      ...projectPages.map((page) => ({ page, place: 'a registered project' as const })),
    ]
      .filter(({ page }) => page.frontmatter.imported_from?.system !== 'reverie')
      .map(({ page, place }): [string, OwnPage] => [ownRowId(page), { filename: page.filename, place }]),
  );
  // The library page that holds the copy of each of its pages, by the mapped name of the row: a replacement may name that row.
  const ownFile = new Map<string, string>();
  const items: PlanItem[] = [];
  const mappedKeys = new Set(mapping.journal.map((entry) => entry.key));

  mapping.pages.forEach((page, index) => {
    const meta = mapping.journal[index];
    const importedFrom = page.frontmatter.imported_from;
    const own = importedFrom === undefined ? undefined : ownPages.get(importedFrom.id);
    if (importedFrom !== undefined && own !== undefined) {
      if (own.place === 'this library') ownFile.set(page.filename, own.filename);
      items.push(ownCopyItem(baseItem(importedFrom.id, meta.key, page.filename), importedFrom, own, exportRecords));
      return;
    }
    const found = stored.get(meta.key) ?? [];
    const draft: PlanItem = {
      ...baseItem(page.frontmatter.imported_from?.id ?? '', meta.key, page.filename),
      secret: secretOf(page),
      base: states[meta.key] ?? { kind: 'active' },
    };
    const journalFor = (file: string): Pick<PlanItem, 'journal' | 'journalChanged'> => {
      const next: ReverieJournalEntry = { key: meta.key, sourceDigest: meta.sourceDigest, page: file, accessedAt: meta.accessedAt };
      return { journal: next, journalChanged: !sameEntry(entries[meta.key], next) };
    };

    if (found.length > 1) {
      items.push({ ...draft, action: 'conflict', reason: 'more than one page is imported from this entry; none is written' });
      return;
    }
    if (found.length === 1) {
      const current = found[0];
      const sourceFrom = current.frontmatter.imported_from;
      const edited = changedByHand(current);
      // A row the export wrote that still holds what it wrote did not change in reverie: its source is not compared. The record does not
      // cover the links of the row, so they are compared here: a link that reverie changed makes the source count as changed.
      const wroteRow = sourceFrom !== undefined && exportRecords.get(rowKey(sourceFrom.layer, sourceFrom.id)) === true;
      const linksDiffer = canonical([current.frontmatter.about ?? [], sourceFrom?.edges ?? []])
        !== canonical([page.frontmatter.about ?? [], page.frontmatter.imported_from?.edges ?? []]);
      const exported = wroteRow && !linksDiffer;
      const sourceChanged = !exported && sourceFrom?.source_digest !== meta.sourceDigest;
      const state = journalFor(current.filename);
      // The row holds what the export wrote and the page does not, and the page was not edited: neither side is written, so it is reported.
      if (exported && !edited && (current.content.trim() !== page.content.replace(/\r\n/g, '\n').trim() || current.frontmatter.title !== page.frontmatter.title)) {
        items.push({ ...draft, action: 'conflict', reason: 'the row holds what an export wrote and the page does not; neither is changed', current, file: current.filename });
        return;
      }
      if (edited) {
        items.push(sourceChanged
          ? { ...draft, action: 'conflict', reason: 'the page was changed by hand and its source changed; not written', current, file: current.filename }
          : { ...draft, action: 'changed-by-hand', reason: 'the page was changed by hand; kept as it is', current, file: current.filename });
        return;
      }
      const stateDiffers = canonical(pageStateOf(current)) !== canonical(draft.base);
      if (sourceChanged && !isActivePage(current) && stateDiffers) {
        items.push({
          ...draft,
          action: 'kept-by-user',
          reason: 'withdrawn or replaced outside this import; its changed source is not written',
          current,
          file: current.filename,
        });
        return;
      }
      if (sourceChanged) {
        items.push({
          ...draft,
          action: 'update',
          reason: 'the source changed since the import',
          current,
          file: current.filename,
          page,
          ...state,
        });
        return;
      }
      items.push({
        ...draft,
        action: 'unchanged',
        reason: state.journalChanged ? 'only the journal entry differs (accessed_at or the page name)' : 'unchanged',
        current,
        file: current.filename,
        ...state,
      });
      return;
    }
    if (states[meta.key] !== undefined) {
      items.push({ ...draft, action: 'removed-in-omc', reason: 'the page was removed in OMC; the entry is not restored' });
      return;
    }
    if (!isPageFilename(page.filename)) {
      items.push({ ...draft, action: 'name-taken', reason: 'the page name is reserved in the wiki; not written' });
      return;
    }
    if (names.has(page.filename)) {
      items.push({ ...draft, action: 'name-taken', reason: 'the name is held by a page that is not imported from this entry; not written' });
      return;
    }
    items.push({
      ...draft,
      action: 'create',
      reason: 'new entry',
      file: page.filename,
      page: asOwner(page) ? asOwnerPage(page) : page,
      ...journalFor(page.filename),
    });
  });

  if (removals) {
    for (const key of Object.keys(entries)) {
      if (mappedKeys.has(key)) continue;
      const found = stored.get(key) ?? [];
      // No page holds the entry: nothing is done, and the journal entry is kept.
      if (found.length === 0) continue;
      if (found.length > 1) {
        items.push({
          ...baseItem(key.slice(0, 12), key, null),
          action: 'conflict',
          reason: 'more than one page is imported from this entry; not withdrawn',
        });
        continue;
      }
      const current = found[0];
      const holding = heldBy(presence, current);
      const inactive = isActivePage(current) ? '' : '; it stays withdrawn or replaced';
      items.push({
        ...baseItem(current.frontmatter.imported_from?.id ?? key.slice(0, 12), key, null),
        reason: 'the entry is not in this run',
        current,
        file: current.filename,
        base: states[key] ?? { kind: 'active' },
        source: holding === undefined
          ? { kind: 'absent' }
          : { kind: 'held', reason: `${holding}; the page and its journal entry are kept${inactive}` },
      });
    }
  }

  const byName = new Map<string, PlanItem>();
  for (const item of items) if (item.mapped !== null) byName.set(item.mapped, item);
  const replacementTo = new Map<string, string>(mapping.replacements.map((link) => [link.from, link.to]));
  const replacedBy = new Map<string, string>(supersessions.map((link) => [link.from, link.to]));
  for (const item of items) {
    if (item.file === null) continue;
    if (item.mapped !== null) {
      const toId = replacedBy.get(item.id);
      if (toId !== undefined) {
        const toName = replacementTo.get(item.mapped);
        const to = toName === undefined ? undefined : byName.get(toName);
        // A replacement that names the copy of a page of this library is replaced by that page.
        const by = to?.file ?? (toName === undefined ? undefined : ownFile.get(toName));
        item.source = { kind: 'replaced', toId, by: by ?? null };
      }
    }
    item.step = nextState(stateInputOf(item, item.current, find));
  }

  const replacements = mapping.replacements.map((link): PlanReplacement => {
    const from = byName.get(link.from);
    const to = byName.get(link.to);
    const settle = (done: boolean, blocked: string | null): PlanReplacement => ({
      fromId: from?.id ?? 'unknown',
      toId: to?.id ?? 'unknown',
      from: link.from,
      to: link.to,
      done,
      blocked,
    });
    if (from === undefined || from.file === null) return settle(false, from?.reason ?? 'the page is not in the library');
    if (from.step.kind === 'keep') return settle(true, null);
    if (from.step.kind === 'set') return settle(false, null);
    if (to !== undefined && to.file === null) return settle(false, to.reason);
    return settle(false, from.step.reason);
  });
  return { items, replacements };
}

/** Reads the library and plans the run from the journal's states, the entries and the database. Read only. */
function planFrom(root: GlobalWiki, input: Omit<PlanInput, 'library' | 'names'>): Plan {
  return planImport({ ...input, library: readAllPages(root), names: new Set(listPages(root)) });
}

/** The pages of the registered projects whose folder exists. The export writes rows for them too. */
function registeredPages(): WikiPage[] {
  return listProjects().flatMap((project) =>
    project.paths.flatMap((checkout) => (existsSync(checkout.path) ? readAllPages(checkout.path) : [])));
}

/** The rows of the source database, with the ones excluded by a tag or skipped by the reader. */
function presenceOf(source: ReverieSnapshot, excludeTags: string[]): Presence {
  const presence: Presence = { rows: new Map(), tables: new Map() };
  const tagged = (tags: string[]): boolean => tags.some((tag) => excludeTags.includes(tag));
  for (const fact of source.facts) {
    presence.rows.set(rowKey('fact', fact.id), tagged(fact.tags) ? EXCLUDED_BY_TAG : 'not imported this run');
  }
  for (const episode of source.episodes) {
    presence.rows.set(rowKey('episode', episode.id), tagged(episode.tags) ? EXCLUDED_BY_TAG : 'not imported this run');
  }
  for (const entity of source.entities) presence.rows.set(rowKey('entity', entity.id), 'not imported this run');
  for (const skip of source.skipped) {
    const layer: string | undefined = LAYER_OF_TABLE[skip.table];
    if (layer === undefined) continue;
    if (skip.id === null) presence.tables.set(layer, `an unreadable row of ${skip.table} has no id: ${skip.reason}`);
    else presence.rows.set(rowKey(layer, skip.id), `unreadable: ${skip.reason}`);
  }
  return presence;
}

/** The facts whose page the library already holds as replaced by the fact the database names. Their replacement is done. */
function settledOf(plan: Plan): Set<string> {
  return new Set(plan.items.filter((item) => item.source.kind === 'replaced' && item.step.kind === 'keep').map((item) => item.id));
}

/**
 * The rows and replacements the import does not carry over: whole rows the mapping left out, unreadable rows and replaced facts. A
 * replacement the library already holds is not dropped. An omission caused by an entry that an excluded tag leaves out (the row itself, a
 * mention or link of it, or a replacement that names it) is counted with the excluded entries, not dropped.
 */
function droppedOf(
  mapping: ReverieMapping,
  settled: ReadonlySet<string>,
  presence: Presence,
  supersessions: ReverieSupersession[],
): Array<{ table: string; id: string | null; reason: string }> {
  return mapping.omitted
    .filter((item) => {
      if (item.field === 'superseded_by') {
        if (item.id === null) return true;
        if (settled.has(item.id)) return false;
        const namedExcluded = supersessions.some((link) => link.from === item.id && excludedId(presence, link.to));
        return !excludedId(presence, item.id) && !namedExcluded;
      }
      if (item.field === null) return true;
      // An entity is never left out by a tag, so only a fact or an episode row can be excluded.
      return ROW_FIELDS.includes(item.field) && (item.field === 'entity_id' || !excludedId(presence, item.id));
    })
    .map((item) => ({ table: item.table, id: item.id, reason: item.reason }));
}

/** True when the fact or the episode with this reverie id is left out by an excluded tag. */
function excludedId(presence: Presence, id: string | null): boolean {
  if (id === null) return false;
  return presence.rows.get(rowKey('fact', id)) === EXCLUDED_BY_TAG || presence.rows.get(rowKey('episode', id)) === EXCLUDED_BY_TAG;
}

/** The held lines of an item: its own held state, or a replacement whose replacing fact is left out by an excluded tag. */
function heldOf(item: PlanItem, presence: Presence): Array<{ id: string; reason: string }> {
  if (item.source.kind === 'held') return [{ id: item.id, reason: item.source.reason }];
  if (item.source.kind === 'replaced' && excludedId(presence, item.source.toId)) {
    return [{ id: item.id, reason: REPLACED_BY_EXCLUDED_REASON }];
  }
  return [];
}

/** The snapshot the mapping reads: private blocks removed from the text when OMC_PRIVATE_TAGS=1, and the entries with an excluded tag left out. */
export function selectSnapshot(source: ReverieSnapshot, env: NodeJS.ProcessEnv, excludeTags: string[]): ReverieSnapshot {
  const text = (value: string): string => importText(value, env);
  const optional = (value: string | null): string | null => (value === null ? null : text(value));
  const kept = (tags: string[]): boolean => !tags.some((tag) => excludeTags.includes(tag));
  return {
    ...source,
    facts: source.facts.filter((fact) => kept(fact.tags)).map((fact) => ({ ...fact, content: text(fact.content) })),
    episodes: source.episodes
      .filter((episode) => kept(episode.tags))
      .map((episode) => ({
        ...episode,
        situation: optional(episode.situation),
        action: optional(episode.action),
        outcome: optional(episode.outcome),
        preemptive: optional(episode.preemptive),
      })),
    entities: source.entities.map((entity) => ({ ...entity, name: text(entity.name) })),
  };
}

/** The import journal: the file of the global library's state, beside its pages. */
export function reverieJournalFile(): string {
  return join(dirname(globalWikiDir()), 'state', 'memory-import', 'reverie.json');
}

export function readJournal(file: string): Journal {
  if (!existsSync(file)) return { databases: {}, states: {}, pending: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`the reverie import journal cannot be read (${file}); nothing was written`);
  }
  if (!isRecord(parsed) || !isRecord(parsed.databases) || !isRecord(parsed.states)) {
    throw new Error(`the reverie import journal has no databases or states (${file}); nothing was written`);
  }
  const journal = parsed as Journal;
  return { ...journal, pending: journal.pending ?? null };
}

function saveJournal(store: JournalStore): void {
  mkdirSync(dirname(store.file), { recursive: true });
  atomicWriteFileSync(store.file, `${JSON.stringify(store.data, null, 2)}\n`);
}

function entriesOf(store: JournalStore): Record<string, ReverieJournalEntry> {
  const existing = store.data.databases[store.pathKey];
  if (existing !== undefined) return existing;
  const created: Record<string, ReverieJournalEntry> = {};
  store.data.databases[store.pathKey] = created;
  return created;
}

/** Marks an item refused and records the error. `action` is the step that failed. */
function refuse(item: PlanItem, reason: string, failures: Array<{ id: string; action: string; reason: string }>): void {
  failures.push({ id: item.id, action: item.action, reason: reason.replace(/^refused: /, '') });
  item.action = 'refused';
  item.reason = reason;
}

/**
 * The page to write for a create or an update, read again under the lock. A page that changed after the plan, or a name that appeared
 * after it, is not overwritten: this throws.
 */
function pageToWrite(root: GlobalWiki, item: PlanItem): WikiPage {
  if (item.page === null || item.file === null) throw new Error('no page to write');
  if (item.action === 'create') {
    if (existsSync(join(getWikiDir(root), item.file))) throw new Error('a page of that name appeared after the plan; not overwritten');
    return item.page;
  }
  const fresh = readPage(root, item.file);
  if (fresh === null || item.current === null || serializePage(fresh) !== serializePage(item.current)) {
    throw new Error('the page changed after the plan; not overwritten, repeat the run');
  }
  return withStoredState(item.page, fresh);
}

function writeBatch(
  root: GlobalWiki,
  batch: PlanItem[],
  store: JournalStore,
  report: WriteCounts,
  failures: Array<{ id: string; action: string; reason: string }>,
  last: boolean,
): void {
  const now = new Date().toISOString();
  const written: string[] = [];
  const entries = entriesOf(store);
  for (const item of batch) {
    if (item.action === 'create' || item.action === 'update') {
      let page: WikiPage;
      try {
        page = pageToWrite(root, item);
      } catch (error) {
        refuse(item, `refused: ${errorMessage(error)}`, failures);
        continue;
      }
      try {
        assertNotBlacklistedInWiki(root, pageTexts(page));
      } catch {
        refuse(item, BLACKLIST_REFUSAL, failures);
        continue;
      }
      try {
        writePageUnsafe(root, page, { op: 'import' });
      } catch (error) {
        refuse(item, `refused: the page cannot be written (${errorMessage(error)})`, failures);
        continue;
      }
      written.push(page.filename);
      report.files.push({ filename: page.filename, sha256: contentSha256(page), digest: ownDigest(page) });
      report.written += 1;
    } else if (item.action === 'unchanged') {
      report.journalOnly += 1;
    }
    if (item.journal !== null) {
      entries[item.key] = item.journal;
      store.data.states[item.key] ??= { kind: 'active' };
    }
  }
  if (written.length > 0) {
    appendLogUnsafe(root, {
      timestamp: now,
      operation: 'ingest',
      pagesAffected: written,
      summary: `Imported ${written.length} entries from reverie`,
    });
  }
  // The index lists the pages: it is rebuilt once, after the last batch, and only when this run wrote a page.
  if (last && report.written > 0) updateIndexUnsafe(root);
  saveJournal(store);
}

/** Writes the new and changed pages and the journal entries that changed, in batches under the wiki lock. */
function writePages(
  root: GlobalWiki,
  plan: Plan,
  store: JournalStore,
  report: WriteCounts,
  batchItems: number,
  afterBatch: ((batch: number) => void) | undefined,
  failures: Array<{ id: string; action: string; reason: string }>,
): void {
  const work = plan.items.filter((item) => item.action === 'create' || item.action === 'update' || (item.action === 'unchanged' && item.journalChanged));
  let batch = 0;
  for (let start = 0; start < work.length; start += batchItems) {
    batch += 1;
    const items = work.slice(start, start + batchItems);
    const last = start + batchItems >= work.length;
    withWikiLock(root, () => writeBatch(root, items, store, report, failures, last));
    afterBatch?.(batch);
  }
}

/**
 * True when the state change of a pending request has landed: its receipt exists, or the page has the state and its history holds the
 * restate write of the request.
 */
export function pendingLanded(root: GlobalWiki, pending: Pending): boolean {
  const { request } = pending;
  if (readReceipt(root, request.requestId) !== null) return true;
  const page = readPage(root, request.page);
  return page !== null
    && canonical(pageStateOf(page)) === canonical(request.state)
    && restateRowOf(root, page.filename, request.requestId) !== undefined;
}

/**
 * Runs the pending state change and records the state it set. Returns the error text when it did not land, or null when it is done. An
 * interruption that landed the change is rethrown and the pending change stays, so the next run completes it.
 */
function finishPending(root: GlobalWiki, store: JournalStore): string | null {
  const pending = store.data.pending;
  if (pending === null) return null;
  try {
    runWikiLifecycle(root, pending.request);
  } catch (error) {
    if (pendingLanded(root, pending)) throw error;
    store.data.pending = null;
    saveJournal(store);
    return errorMessage(error);
  }
  store.data.states[pending.key] = pending.request.state;
  store.data.pending = null;
  saveJournal(store);
  return null;
}

/** Sets the state of one page. The step is checked against the page as it is now, then the change runs as a pending request. */
function setState(root: GlobalWiki, store: JournalStore, item: PlanItem): void {
  const { step } = item;
  if (item.file === null || step.kind !== 'set') throw new Error('no state to set');
  const fresh = readPage(root, item.file);
  if (fresh === null) throw new Error('the page changed after the plan; repeat the run');
  const again = nextState(stateInputOf(item, fresh, (filename) => readPage(root, filename)));
  if (canonical(again) !== canonical(step)) throw new Error('the page changed after the plan; repeat the run');
  const { state } = step;
  const target = state.by === undefined ? null : readPage(root, state.by);
  if (state.by !== undefined && target === null) throw new Error(`the page that replaces it is missing: ${state.by}`);
  const lifecycleAt = fresh.frontmatter.lifecycle_at;
  const at = target !== null && (lifecycleAt === undefined || Date.parse(target.frontmatter.created) > Date.parse(lifecycleAt))
    ? target.frontmatter.created
    : undefined;
  const reason = state.kind === 'active' ? RESTORE_REASON : state.kind === 'withdrawn' ? WITHDRAW_REASON : SUPERSEDE_REASON;
  const request: Pending['request'] = {
    action: 'restate',
    page: fresh.filename,
    state,
    expectedRevision: revisionOf(fresh),
    requestId: requestIdOf('state', fresh.filename, revisionOf(fresh), state.kind, state.by ?? ''),
    reason,
    ...(at === undefined ? {} : { at }),
  };
  store.data.pending = { key: item.key, request };
  saveJournal(store);
  const error = finishPending(root, store);
  if (error !== null) throw new Error(error);
}

/**
 * Sets the states the plan asks for: restores first, then replacements in their order, then withdrawals. Returns how many replacements
 * were set. A state that fails is listed in `failures`, and a replacement that fails also in `blocked`. An interrupted change throws.
 */
function applyStates(
  root: GlobalWiki,
  plan: Plan,
  store: JournalStore,
  blocked: Array<{ from: string; reason: string }>,
  failures: Array<{ id: string; action: string; reason: string }>,
): number {
  const mappedItem = new Map<string, PlanItem>();
  for (const item of plan.items) if (item.mapped !== null) mappedItem.set(item.mapped, item);
  const ordered = [
    ...plan.items.filter((item) => item.step.kind === 'set' && item.source.kind === 'active'),
    ...plan.replacements.flatMap((link) => {
      const item = mappedItem.get(link.from);
      return item !== undefined && item.step.kind === 'set' && item.source.kind === 'replaced' ? [item] : [];
    }),
    ...plan.items.filter((item) => item.step.kind === 'set' && item.source.kind === 'absent'),
  ];
  let applied = 0;
  for (const item of ordered) {
    // A refused text leaves the page as it is. Only a restore needs that text; a replacement or a withdrawal is set all the same.
    if (item.action === 'refused' && item.source.kind === 'active') {
      item.stateError = item.reason;
      continue;
    }
    // A refused create has no page to set a state on. Its refusal is reported by the write; a replacement it was to make is blocked by it.
    if (item.action === 'refused' && item.current === null) {
      if (item.source.kind === 'replaced') blocked.push({ from: item.id, reason: item.reason });
      continue;
    }
    const action = item.source.kind === 'active' ? 'restore' : item.source.kind === 'replaced' ? 'supersede' : 'withdraw';
    try {
      setState(root, store, item);
      if (item.source.kind === 'replaced') applied += 1;
    } catch (error) {
      if (store.data.pending !== null) throw error;
      const reason = errorMessage(error);
      item.stateError = reason;
      failures.push({ id: item.id, action, reason });
      if (item.source.kind === 'replaced') blocked.push({ from: item.id, reason: `refused: ${reason}` });
    }
  }
  return applied;
}

function replacementReportOf(
  plan: Plan,
  applied: number,
  failed: Array<{ from: string; reason: string }>,
): ReverieReplacementReport {
  const blocked = [
    ...plan.replacements.flatMap((link) => (link.blocked === null ? [] : [{ from: link.fromId, reason: link.blocked }])),
    ...failed,
  ];
  const blockedIds = new Set(blocked.map((block) => block.from));
  return {
    applied,
    alreadyDone: plan.replacements.filter((link) => link.done).length,
    // A replacement that could not be set is listed as blocked, so it is not counted as ready too.
    ready: plan.replacements.filter((link) => !link.done && link.blocked === null && !blockedIds.has(link.fromId)).length,
    blocked,
  };
}

/** True when the plan updates a page or sets a state: each of those needs OMC_WIKI_HISTORY=1. */
function needsHistory(plan: Plan): boolean {
  return plan.items.some((item) => item.action === 'update' || item.step.kind === 'set');
}

/**
 * The differences --verify reports from the plan. A held entry is not one: its row is still in the database. An excluded or unreadable
 * row is not a change. Dropped rows are counted by the caller.
 */
function verifyDiffs(plan: Plan, pending: Pending | null): string[] {
  const diffs = plan.items.flatMap((item) => {
    const rows = rowsOf(item).filter((row) => row.action !== 'held');
    if (rows.length > 0) return rows.map((row) => `${row.id}: ${row.action}, ${row.reason}`);
    return item.journalChanged ? [`${item.id}: ${item.action}, ${item.reason}`] : [];
  });
  for (const link of plan.replacements) {
    if (!link.done || link.blocked !== null) diffs.push(`replacement ${link.fromId} -> ${link.toId}: ${link.blocked ?? 'not yet applied'}`);
  }
  if (pending !== null) diffs.push(`${pending.key.slice(0, 12)}: a state change is not finished`);
  return diffs;
}

function sha256Of(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * The sha256 of a page as the preview shows it: its text without the revision number that the history adds when the page is written, so a
 * preview and a history-enabled write agree on the text.
 */
function contentSha256(page: WikiPage): string {
  const frontmatter: WikiPageFrontmatter = { ...page.frontmatter };
  delete frontmatter.revision;
  return sha256Of(serializePage({ filename: page.filename, frontmatter, content: page.content }));
}

/**
 * Whether the run approves the page an item writes. Its state must be the one the database gives: kept as it is, or set by this run. In a
 * preview (`settled` false) a state the run is to set counts as set. An excluded tag that leaves out the replacing entry holds the page.
 */
function approvesItem(item: PlanItem, presence: Presence, settled: boolean): boolean {
  if (item.source.kind === 'replaced' && excludedId(presence, item.source.toId)) return false;
  return item.step.kind === 'keep' || (!settled && item.step.kind === 'set');
}

function sumOf(filename: string, sha256: string, approved: boolean): ReverieSum {
  return approved ? { filename, sha256 } : { filename, sha256, held: true };
}

/** The pages a plan writes, with the sha256 of the bytes each is written with: the sums the preview shows for --approve. */
function sumsOf(plan: Plan, presence: Presence): ReverieSum[] {
  return plan.items.flatMap((item): ReverieSum[] => {
    if (item.file === null || item.page === null) return [];
    const approved = approvesItem(item, presence, false);
    if (item.action === 'create') return [sumOf(item.file, contentSha256(item.page), approved)];
    if (item.action === 'update' && item.current !== null) {
      return [sumOf(item.file, contentSha256(withStoredState(item.page, item.current)), approved)];
    }
    return [];
  });
}

/** The files of the pages the run may approve, judged from the plan as it stands after the run. */
function approvableFilesOf(plan: Plan, presence: Presence): Set<string> {
  return new Set(plan.items.flatMap((item) => (item.file !== null && approvesItem(item, presence, true) ? [item.file] : [])));
}

/**
 * Approves the pages this run wrote whose text is the sum the preview showed, in one write of the approvals file. The sum approved is the
 * sha256 of the file as it stands now. A page that differs is not approved and is listed as a failure. Returns how many pages were approved.
 */
function approveWritten(
  root: GlobalWiki,
  written: WrittenPage[],
  shown: ReverieSum[],
  failures: Array<{ id: string; action: string; reason: string }>,
): number {
  const shownBy = new Map(shown.map((sum) => [sum.filename, sum.sha256] as const));
  const approvals: EntryApproval[] = [];
  for (const page of written) {
    const fresh = readPage(root, page.filename);
    // A state set after the write changes only the library's own fields, so the imported text must still be the one written.
    if (shownBy.get(page.filename) === page.sha256 && fresh !== null && ownDigest(fresh) === page.digest) {
      approvals.push({ entryId: page.filename, sha256: sha256Of(readFileSync(join(getWikiDir(root), page.filename))) });
    } else {
      failures.push({ id: page.filename, action: 'approve', reason: 'the page differs from the one the preview showed; not approved' });
    }
  }
  if (approvals.length === 0) return 0;
  try {
    approveGlobalEntries(approvals);
  } catch (error) {
    failures.push({ id: '-', action: 'approve', reason: errorMessage(error) });
    return 0;
  }
  return approvals.length;
}

/** A page of the plan that is approved before the run: the sha256 its approval names, and its approval digest. */
interface ApprovedBefore {
  filename: string;
  sha256: string;
  digest: string;
}

/** The sha256 of a page file as it stands, or null when the library has no such file. */
function fileSha256(root: GlobalWiki, filename: string): string | null {
  const path = join(getWikiDir(root), filename);
  return existsSync(path) ? sha256Of(readFileSync(path)) : null;
}

/**
 * The pages of the plan that are approved as they stand now: the page of each item, the page an item is replaced by, the page that replaces
 * it, and the user's pages that a replacement names. The run reads them before it writes anything: a state or a link write changes the bytes
 * of a page, and the approval names the bytes. Read only. An approval store that is damaged is listed as a failure, and no page is kept.
 */
function approvedBeforeOf(
  root: GlobalWiki,
  plan: Plan,
  failures: Array<{ id: string; action: string; reason: string }>,
): ApprovedBefore[] {
  let approved: ReadonlyMap<string, string>;
  try {
    approved = approvedHashesUnder(GLOBAL_STORAGE_KEY);
  } catch (error) {
    if (!(error instanceof ApprovalError)) throw error;
    failures.push({ id: '-', action: 'approve', reason: errorMessage(error) });
    return [];
  }
  const files = new Set<string>();
  for (const item of plan.items) {
    if (item.file !== null) files.add(item.file);
    // A replacement writes the back link into the page that replaces the entry, and into the user's page it names: their bytes change too.
    if (item.source.kind === 'replaced' && item.source.by !== null) files.add(item.source.by);
    const replacement = item.current?.frontmatter.superseded_by;
    if (replacement !== undefined) files.add(replacement);
  }
  const pages: ApprovedBefore[] = [];
  for (const filename of files) {
    if (!approved.has(filename)) continue;
    const sha256 = fileSha256(root, filename);
    const page = sha256 === null ? null : readPage(root, filename);
    if (sha256 !== null && page !== null && approved.get(filename) === sha256) {
      pages.push({ filename, sha256, digest: approvalDigest(page) });
    }
  }
  return pages;
}

/**
 * Gives each page approved before the run the approval of the bytes it has now, when the run changed only its states or links. The text the
 * approval names must be the one it had. The move names the sha256 the approval had before the run, and the approvals file checks it under its
 * lock: an approval revoked during the run does not come back. Returns the names of the pages whose approval was given to new bytes. A refused
 * write is listed as a failure.
 */
function keepApprovals(
  root: GlobalWiki,
  before: ApprovedBefore[],
  failures: Array<{ id: string; action: string; reason: string }>,
): string[] {
  const moves: GlobalApprovalMove[] = [];
  for (const page of before) {
    const fresh = readPage(root, page.filename);
    if (fresh === null || approvalDigest(fresh) !== page.digest) continue;
    const sha256 = fileSha256(root, page.filename);
    if (sha256 !== null && sha256 !== page.sha256) moves.push({ entryId: page.filename, fromSha256: page.sha256, sha256 });
  }
  if (moves.length === 0) return [];
  try {
    return moveGlobalApprovals(moves).map((approval) => approval.entryId);
  } catch (error) {
    failures.push({ id: '-', action: 'approve', reason: errorMessage(error) });
    return [];
  }
}

/** One link of the database as the rows give it: the two ids and the kind the database gives it. */
interface LinkRow {
  from: string;
  to: string;
  type: string;
}

/** The links the database holds: its memory edges, then its legacy fact links. */
function linkRowsOf(snapshot: ReverieSnapshot): LinkRow[] {
  return [
    ...snapshot.edges.map((edge): LinkRow => ({ from: edge.srcId, to: edge.dstId, type: edge.edgeType })),
    ...snapshot.legacyLinks.map((link): LinkRow => ({ from: link.factId, to: link.episodeId, type: link.linkType })),
  ];
}

function relationKeyOf(rel: string, to: string): string {
  return `${rel}\n${to}`;
}

/** A page this run keeps in sync: written or kept by the import, so its links are set from the database. */
function inSync(item: PlanItem | undefined): item is PlanItem & { file: string } {
  return item !== undefined && item.mapped !== null && item.file !== null
    && (item.action === 'create' || item.action === 'update' || item.action === 'unchanged');
}

/** The links one page of this run should hold from the database, by relation key, and the reverie relations it keeps for other reasons. */
interface LinkWish {
  wanted: Map<string, WikiRelation>;
  /** Reverie relations the page keeps although their link is not written this run: an end is not in sync, so the link is not judged. */
  retained: Set<string>;
}

interface LinkPlan {
  /** Every page this run keeps in sync, and every entry that left the database, by file name. */
  pages: Map<string, LinkWish>;
  /** The links that did not become a relation, by reason; `failed` is counted when they are written. */
  notLinked: Omit<ReverieLinkReport['notLinked'], 'failed'>;
  /** The links in the database. */
  source: number;
}

/** Which links of the database become relations of this run's pages, and why the others do not. */
function planLinks(snapshot: ReverieSnapshot, mapping: ReverieMapping, items: PlanItem[]): LinkPlan {
  const fileOf = new Map<string, string>();
  for (const page of mapping.pages) {
    const id = page.frontmatter.imported_from?.id;
    if (id !== undefined && !fileOf.has(id)) fileOf.set(id, page.filename);
  }
  const itemOf = new Map<string, PlanItem>();
  for (const item of items) {
    if (item.mapped !== null) itemOf.set(item.mapped, item);
  }
  const pages = new Map<string, LinkWish>();
  for (const item of items) {
    if (inSync(item)) {
      pages.set(item.file, { wanted: new Map(), retained: new Set() });
      continue;
    }
    // An entry that left the database is withdrawn: nothing of the database is wanted on its page, so its reverie links go.
    // Its links with another source, made in OMC, stay.
    if (item.source.kind === 'absent' && item.file !== null && !pages.has(item.file)) {
      pages.set(item.file, { wanted: new Map(), retained: new Set() });
    }
  }
  const rows = linkRowsOf(snapshot);
  const notLinked = { missingEnd: 0, selfLink: 0, unknownKind: 0, notSynced: 0, duplicate: 0 };
  for (const row of rows) {
    const fromFile = fileOf.get(row.from);
    const toFile = fileOf.get(row.to);
    if (fromFile === undefined || toFile === undefined) {
      notLinked.missingEnd += 1;
      continue;
    }
    if (row.from === row.to) {
      notLinked.selfLink += 1;
      continue;
    }
    const rel = relationNameOf(row.type);
    if (rel === null) {
      notLinked.unknownKind += 1;
      continue;
    }
    const owner = itemOf.get(fromFile);
    const target = itemOf.get(toFile);
    const wish = inSync(owner) ? pages.get(owner.file) : undefined;
    if (wish === undefined || !inSync(target)) {
      notLinked.notSynced += 1;
      const targetFile = target?.file ?? null;
      if (wish !== undefined && targetFile !== null) wish.retained.add(relationKeyOf(rel, targetFile));
      continue;
    }
    const key = relationKeyOf(rel, target.file);
    if (wish.wanted.has(key)) {
      notLinked.duplicate += 1;
      continue;
    }
    wish.wanted.set(key, { rel, to: target.file, source: REVERIE_SOURCE, evidence: '' });
  }
  return { pages, notLinked, source: rows.length };
}

/** The relations a page holds once this run's links are set: the kept ones, then the new ones. Counts what is added and removed. */
function mergeLinks(existing: WikiRelation[], wish: LinkWish): { relations: WikiRelation[]; added: number; removed: number } {
  const keep = new Set([...wish.wanted.keys(), ...wish.retained]);
  const kept = existing.filter((relation) => relation.source !== REVERIE_SOURCE || keep.has(relationKeyOf(relation.rel, relation.to)));
  const have = new Set(kept.filter((relation) => relation.source === REVERIE_SOURCE).map((relation) => relationKeyOf(relation.rel, relation.to)));
  const added = [...wish.wanted].filter(([key]) => !have.has(key)).map(([, relation]) => relation);
  return { relations: [...kept, ...added], added: added.length, removed: existing.length - kept.length };
}

interface LinkWrites {
  linked: number;
  created: number;
  removed: number;
  failed: number;
}

/** Sets one page's links. A page that cannot take them counts its links as failed, and the run goes on. */
function linkFile(
  root: GlobalWiki,
  file: string,
  wish: LinkWish,
  apply: boolean,
  writes: LinkWrites,
  failures: Array<{ id: string; action: string; reason: string }>,
): void {
  const total = wish.wanted.size;
  try {
    const page = readPage(root, file);
    if (apply && page === null) throw new Error('the page is not in the library');
    const unreadable = page === null ? undefined : unreadableRelationsReason(page);
    if (unreadable !== undefined) throw new Error(unreadable);
    const merged = mergeLinks(page?.frontmatter.relations ?? [], wish);
    if (apply && page !== null && (merged.added > 0 || merged.removed > 0)) {
      const frontmatter: WikiPageFrontmatter = { ...page.frontmatter };
      if (merged.relations.length > 0) frontmatter.relations = merged.relations;
      else delete frontmatter.relations;
      writePageUnsafe(root, { ...page, frontmatter }, { op: 'import' });
    }
    writes.linked += total;
    writes.created += merged.added;
    writes.removed += merged.removed;
  } catch (error) {
    writes.failed += total;
    if (apply) failures.push({ id: file, action: 'link', reason: errorMessage(error) });
  }
}

/**
 * Sets the links of every page in `pages`, or only counts them (apply false). A batch of pages is written under one wiki lock, as the
 * pages are. A read that has no page (a page this preview would create) holds no relation.
 */
function syncLinks(
  root: GlobalWiki,
  pages: Map<string, LinkWish>,
  apply: boolean,
  failures: Array<{ id: string; action: string; reason: string }>,
): LinkWrites {
  const writes: LinkWrites = { linked: 0, created: 0, removed: 0, failed: 0 };
  const entries = [...pages];
  for (let start = 0; start < entries.length; start += REVERIE_IMPORT_BATCH_ITEMS) {
    const batch = entries.slice(start, start + REVERIE_IMPORT_BATCH_ITEMS);
    const each = (): void => {
      for (const [file, wish] of batch) linkFile(root, file, wish, apply, writes, failures);
    };
    if (apply) withWikiLock(root, each);
    else each();
  }
  return writes;
}

function linkReportOf(plan: LinkPlan, writes: LinkWrites): ReverieLinkReport {
  return {
    source: plan.source,
    linked: writes.linked,
    created: writes.created,
    removed: writes.removed,
    notLinked: { ...plan.notLinked, failed: writes.failed },
  };
}

/**
 * Imports the reverie database into the global library. Nothing is written unless `apply` is set. Throws when the database cannot be read,
 * when the journal cannot be read, or when the run is refused (off-record, or a write that needs OMC_WIKI_HISTORY=1 without it).
 */
export async function importReverieDb(options: ReverieImportOptions): Promise<ReverieImportReport> {
  const env = options.env ?? process.env;
  const root = globalWikiOf(options.projectRoot);
  const pathKey = resolve(options.dbPath);
  const source = (options.read ?? readReverieDb)(options.dbPath);
  const removals = source.facts.length + source.episodes.length + source.entities.length > 0;
  const excludeTags = options.excludeTags ?? [];
  const snapshot = selectSnapshot(source, env, excludeTags);
  const mapping = mapReverieSnapshot(snapshot);
  const presence = presenceOf(source, excludeTags);
  const exportRecords = source.exportRecords ?? new Map<string, boolean>();
  // Only a copy of an export has records, so the registered projects are read only for it.
  const projectPages = exportRecords.size === 0 ? [] : registeredPages();
  const journalFile = options.journalFile ?? reverieJournalFile();
  const store: JournalStore = { file: journalFile, pathKey, data: readJournal(journalFile) };
  // The preview passes no list, so every new page takes the owner's origin in it. A write takes it only for a page whose text the preview
  // showed under its name: a page changed after the preview keeps the imported origin.
  const shownBy = options.shown === undefined ? null : new Map(options.shown.map((sum) => [sum.filename, sum.sha256] as const));
  const ownerOf = (page: WikiPage): boolean => options.asOwner === true
    && (shownBy === null || shownBy.get(page.filename) === contentSha256(asOwnerPage(page)));
  const planNow = (): Plan => {
    const states = { ...store.data.states };
    const pending = store.data.pending;
    if (pending !== null && pendingLanded(root, pending)) states[pending.key] = pending.request.state;
    return planFrom(root, {
      mapping,
      entries: entriesOf(store),
      states,
      removals,
      presence,
      supersessions: source.supersessions,
      asOwner: ownerOf,
      exportRecords,
      projectPages,
    });
  };

  const preview = planNow();
  const secretIds = [...new Set(preview.items.filter((item) => item.secret).map((item) => item.id))];
  const linkPlan = planLinks(snapshot, mapping, preview.items);
  const warnings: string[] = [];
  if (secretIds.length > 0 && env.OMC_EMBED_URL?.trim()) warnings.push(EMBED_WARNING);
  const report: ReverieImportReport = {
    applied: options.apply,
    items: [],
    written: 0,
    journalOnly: 0,
    replacements: replacementReportOf(preview, 0, []),
    omitted: mapping.omitted.length,
    secretIds,
    warnings,
    indexError: null,
    verifyDiffs: null,
    dropped: [],
    held: [],
    failures: [],
    sums: sumsOf(preview, presence),
    approved: 0,
    approvalsKept: 0,
    historyRequired: needsHistory(preview) || store.data.pending !== null,
    links: linkReportOf(linkPlan, syncLinks(root, linkPlan.pages, false, [])),
  };

  let executed = preview;
  let final = preview;
  if (options.apply) {
    const refusal = options.refusal ? options.refusal() : memoryWriteRefusal(env);
    if (refusal !== null) throw new Error(refusal);
    if (report.historyRequired && !historyEnabled()) throw new Error(HISTORY_REASON);
    const failures = report.failures;
    // Read before the pending change and the first write: the approval of a page names its bytes, and the states and links change them.
    const approvedBefore = approvedBeforeOf(root, preview, failures);
    const counts: WriteCounts = { written: 0, journalOnly: 0, files: [] };
    const blocked: Array<{ from: string; reason: string }> = [];
    let applied = 0;
    let completed = false;
    let settleFailure: { error: unknown } | null = null;
    try {
      // Inside the try: a rethrown interrupted change still gives the approvals of the run to the bytes it leaves.
      const pending = store.data.pending;
      if (pending !== null) {
        const error = finishPending(root, store);
        if (error !== null) failures.push({ id: pending.key.slice(0, 12), action: 'restate', reason: error });
        executed = planNow();
      }
      report.sums = sumsOf(executed, presence);
      writePages(root, executed, store, counts, options.batchItems ?? REVERIE_IMPORT_BATCH_ITEMS, options.afterBatch, failures);
      applied = applyStates(root, executed, store, blocked, failures);
      // The links come after every page and state of the run.
      const writtenLinks = planLinks(snapshot, mapping, executed.items);
      const linkWrites = syncLinks(root, writtenLinks.pages, true, failures);
      report.links = linkReportOf(writtenLinks, linkWrites);
      completed = true;
    } finally {
      // Settled last, and also when the run stops: a replacement writes the back link into the replacing page, so the approvals are given to
      // the bytes the states and links leave. Only a page whose state the plan after the run holds as the database gives is approved.
      // An error here must not hide the error that stops the run. A plan that cannot be read approves nothing.
      try {
        // A page whose approval was kept is not approved again: the approval it had is the one the run keeps.
        const kept = new Set(keepApprovals(root, approvedBefore, failures));
        report.approvalsKept = kept.size;
        final = planNow();
        const approvable = approvableFilesOf(final, presence);
        const toApprove = counts.files.filter((page) => approvable.has(page.filename) && !kept.has(page.filename));
        report.approved += options.approve === true ? approveWritten(root, toApprove, options.shown ?? [], failures) : 0;
      } catch (error) {
        if (completed) settleFailure = { error };
      }
    }
    // Raised after the finally block, and only when the run completed: the error that stops a run is never hidden by this one.
    if (settleFailure !== null) throw settleFailure.error;
    report.written = counts.written;
    report.journalOnly = counts.journalOnly;
    report.replacements = replacementReportOf(final, applied, blocked);
    try {
      const egress = memoryEgress(options.projectRoot, options.projectRoot);
      await refreshIndex(options.projectRoot, egress);
      if (existsSync(root.wikiDir)) await refreshGlobalIndex(egress);
    } catch (error) {
      report.indexError = errorMessage(error);
    }
  }

  report.items = executed.items.flatMap(rowsOf);
  report.held = executed.items.flatMap((item) => heldOf(item, presence));
  report.dropped = droppedOf(mapping, settledOf(final), presence, source.supersessions);
  if (options.verify) report.verifyDiffs = verifyDiffs(final, store.data.pending);
  return report;
}
