/**
 * recall_search: one query over the context stores. Each scope is read in parallel (notepad, project memory, wiki, shared
 * memory, the output index and session history), gets 3 s to answer, and keeps the keyword hits that contain at least half of the
 * query words, counted over the whole text; the output index and session history keep what their own search matched.
 * Hits are de-duplicated by their normalized text; project scopes come before session history, and output hits below 0.5 after it. A scope that fails
 * or runs late is named in scope_errors and the other scopes still answer.
 * Registered only when OMC_RECALL_SEARCH=1 is set when the server starts: in the standalone registry (tool-registry.ts), in the
 * in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts).
 * With OMC_MEMORY_INDEX=1 the notepad, project-memory and wiki scopes are answered by the memory index, whose hits are not counted again.
 * With OMC_MEMORY=1 the wiki scope is the memory groups: this project's wiki (and the wiki of its linked worktree, labelled with its
 * branch), its notes and directives, its Claude Code notes, its team folder and the global library are ranked together by rankMemory,
 * and mergeMemoryResults orders them in windows of score, newest day first; other consented projects come last (at most two, with the notes
 * of the allowed Claude Code folders among them), and the notes of the home directory's folder count as the library. The
 * project's pages, notes and directives and the library's pages come from one index search. Every index search of one call takes the same
 * query vector, so the query is embedded once. A superseded or
 * withdrawn page is read only to hide its copies.
 * Under OMC_MEMORY=1 an entry whose mirrored file is missing is left out of the memory groups, and the reply counts the entries left out and
 * names memory_entry show for them. Each such entry's file is checked once per call, however many phrasings the call has.
 * Under OMC_MEMORY=1 a reply keeps each hit's whole text up to 16 000 bytes; a hit that is cut names `memory_entry show` with its ref when that ref opens an entry.
 * The refs of the memory groups are the kinds of entry-ref.ts, so each source has a ref of its own that memory_entry show opens.
 * The arguments about, as_of, refine, projects, phrasings, type and tags exist only with OMC_MEMORY=1. Each phrasing is searched like the
 * query, and the lists are fused by reciprocal rank fusion; the type and tag filter keeps only the hits whose store gives them tags.
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { readNotepad } from '../hooks/notepad/index.js';
import { loadProjectMemory } from '../hooks/project-memory/index.js';
import { isServedByPage, type CustomNote, type ProjectMemory, type UserDirective } from '../hooks/project-memory/types.js';
import { isDirectiveActive } from '../hooks/project-memory/directive-lifecycle.js';
import { resolveProjectMemoryRoot } from '../hooks/project-memory/root.js';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { stripPrivate } from '../../scripts/lib/private-tags.mjs';
import { branchNameOf, encodeEntryRef, isLinkedWorktree, pageFileOf, parseEntryRef } from '../features/memory/entry-ref.js';
import { mirrorOf, mirrorPresence, type MirrorPresence } from '../features/memory/source-presence.js';
import { isAutomaticNote } from '../hooks/memory-recall/candidates.js';
import { queryWiki } from '../hooks/wiki/query.js';
import { sha256Hex } from '../hooks/wiki/history.js';
import { edgeLine, neighborsOf } from '../hooks/wiki/graph.js';
import { type MemoryRankCandidate, type MemoryRankQuery, rankMemory } from '../hooks/wiki/memory-rank.js';
import { getWikiDir, hasUnknownLifecycle, isActivePage, readAllPages, readPageFile, serializePage, type GlobalWiki } from '../hooks/wiki/storage.js';
import type { WikiPage } from '../hooks/wiki/types.js';
import { globalWikiOf } from '../features/memory/global.js';
import { entriesAt } from '../features/memory/past.js';
import { trustedDirectory } from '../lib/trusted-directory.js';
import { approvedHashesOf, approvedHashesUnder, GLOBAL_STORAGE_KEY } from '../features/memory/approvals.js';
import { approvableOf } from '../features/memory/approvable.js';
import { otherHitKey, searchConsentedProjects } from '../features/memory/project-search.js';
import { MAX_OTHER_PROJECT_RESULTS, type MemoryCandidate, type MemoryGroup, type MemoryState, mergeMemoryResults } from '../features/memory/merge-results.js';
import { readOtherTeamEntries, type TeamEntry } from '../features/memory/team.js';
import { TeamKeysError } from '../features/memory/team-link.js';
import {
  foldText,
  memoryIndexEnabled,
  type MemoryDoc,
  type MemoryKind,
  type MemoryMatchMode,
  type MemoryScope,
  type MemoryWikiMatch,
  type MemoryWikiSearch,
  nativeMemoryDocs,
  originWeight,
  searchGlobalLibrary,
  searchMemoryWiki,
  sharedQueryVector,
  tokensOf,
  wikiOriginOf,
} from '../hooks/wiki/memory-index.js';
import { isSharedMemoryEnabled, listEntries, listNamespaces, readEntry } from '../lib/shared-memory.js';
import {
  getOmcRoot,
  resolveWorkingDirectoryOrLinkedWorktree,
  sameCanonicalPath,
  validateWorkingDirectory,
  validateWorkingDirectoryOrLinkedWorktree,
} from '../lib/worktree-paths.js';
import { NO_PROJECT_REASON, type NoProject, noProjectOf } from '../lib/memory-location.js';
import { searchSessionHistory, sessionFragmentOf } from '../features/session-history-search/index.js';
import { maskSessionText } from './session-history-tools.js';
import {
  closeStore,
  ftsStoreUnavailableReason,
  openStore,
  search as searchOutputs,
} from '../../scripts/lib/fts-store.mjs';
import { OUTPUT_INDEX_NAME, OUTPUT_RETENTION_DAYS } from '../../scripts/lib/tool-output-compress.mjs';
import { MemoryLocationRefused, resolveWikiRoot } from './wiki-root.js';
import { memoryEgress } from '../lib/external-policy.js';

export const RECALL_SCOPES = ['notepad', 'project-memory', 'wiki', 'shared-memory', 'outputs', 'sessions'] as const;
export type RecallScope = (typeof RECALL_SCOPES)[number];

/** An async scope that has not answered within this time is left out and named in scope_errors; a synchronous read is not cut off. */
export const RECALL_SCOPE_TIMEOUT_MS = 3000;
const DEFAULT_LIMIT = 5;
const LIMIT_MAX = 10;
// Each store is asked for up to 4 times the hits the reply keeps (at most 40): the word filter drops partial matches after the
// stores answer, so the top `limit` hits of a store can all be dropped while a fuller match ranks lower.
const STORE_FETCH_FACTOR = 4;
const STORE_FETCH_MAX = 40;
/** The longest reply, in bytes. */
const REPLY_MAX_BYTES = 3000;
/** The longest reply under OMC_MEMORY=1, in bytes: each hit keeps its whole text while the reply fits. */
const MEMORY_REPLY_MAX_BYTES = 16000;
/** The longest block of neighbour lines, in bytes, and how many edges it may name. Neighbours never take a hit's place. */
const NEIGHBOR_MAX_BYTES = 600;
const NEIGHBOR_MAX_LINES = 5;
/** The order of scopes in the reply, lower first. Memory hits carry their own order (see mergeMemoryResults). */
const SCOPE_RANK: Record<RecallScope, number> = {
  notepad: 0,
  'project-memory': 0,
  wiki: 0,
  'shared-memory': 10,
  outputs: 10,
  sessions: 20,
};
/** An output hit below half of the query words comes after session history. */
const OUTPUT_LOW_RANK = 30;
/** The order class of the project memory notes under OMC_MEMORY=1, after the wiki pages (lower first). */
const NOTES_TIER = 1;
/** The order class of a result of another consented project under OMC_MEMORY=1, after the notes (lower first). */
const OTHER_PROJECT_TIER = 4;
/** The notice of a reply whose query vector was not computed: its hits are keyword hits. */
const QUERY_NOT_EMBEDDED_NOTICE = 'vector search: query not embedded';
/** The notice of a reply whose library index did not answer: the library was not searched for it. */
const LIBRARY_NOT_SEARCHED_NOTICE = 'global library not searched: its index did not answer';
/** Top-level project memory fields that hold no recallable facts. */
const PROJECT_MEMORY_METADATA = new Set(['version', 'lastScanned', 'projectRoot']);
/** A session transcript holds a recall_search call as a tool_use block (its name, then its input), and its reply as a tool_result that starts with `recall_search:`. Tested on the start of the entry's text. */
const RECALL_CALL = /^(?:\S*__)?recall_search[: ]/;
const EPOCH_DAY = '1970-01-01';
const NO_ORDER = Number.MAX_SAFE_INTEGER;

export interface RecallHit {
  scope: RecallScope;
  /** Where the hit is: a page id, a notepad line, a session id, a memory key or an output sha. */
  ref: string;
  text: string;
  /** The whole text the query words are counted in, when `text` is only an excerpt of it. Defaults to `text`. */
  countText?: string;
  /** Set by a reader whose store decided the match (memory index, output index, session history): the hit is kept, with this score. */
  storeScore?: number;
  /** Where the hit came from, for the memory groups: `project`, `branch:<name>`, `team`, `global`, `project:<id>` or `claude-notes`. */
  label?: string;
  /** Position of a memory hit in the merged order; hits without one keep their scope order. */
  order?: number;
  /** Order class of a project memory note under OMC_MEMORY=1, lower first (see NOTES_TIER); hits without one keep their scope order. */
  tier?: number;
  /** Under OMC_MEMORY=1: the day the page starts, YYYY-MM-DD. Absent when the day is not known. */
  date?: string;
  /** Under OMC_MEMORY=1: `not-approved` when the owner has not approved this text on this computer; `automatic` for a learned note. */
  approval?: 'not-approved' | 'automatic';
  /** Under OMC_MEMORY=1 a note, directive or Claude Code note of the project memory: left out when the wiki scope answers, as it ranks them too. */
  wikiCovered?: true;
  /** The tags of the entry, its `type:<value>` tag among them; absent when its store keeps none. Read by the type and tag filter under OMC_MEMORY=1. */
  tags?: readonly string[];
  /** Identity of a session fragment, the same under every phrasing (see sessionFragmentOf). Set by the session reader only, and never shown in a reply. */
  fragment?: string;
}

export interface RankedRecallHit extends RecallHit {
  /** Share of the query words the hit contains, at least 0.5 for a keyword hit; for a store-matched hit, the store's score. */
  score: number;
}

/** The mirror checks of one recall_search call: each entry's mirrored file is checked once, and the entries left out are named. */
interface MirrorChecks {
  /** The state of the mirrored file of each entry checked, by ref. */
  presence: Map<string, MirrorPresence>;
  /** The refs of the entries left out because their mirrored file is missing. */
  hidden: Set<string>;
}

export interface RecallContext {
  /** The project root, validated. */
  root: string;
  /** The root the notepad, project-memory and wiki readers and their index address, resolved once per call: the memory location under OMC_MEMORY=1, the directory itself in no project, else `root`. */
  memoryRoot: string;
  /** The home directory or filesystem root of a call, or null. Its project memory is not read: the wiki scope reads the library alone. */
  noProject: NoProject | null;
  workingDirectory?: string;
  query: string;
  limit: number;
  /** `all` when every query word is required (refine), `any` otherwise. */
  mode: MemoryMatchMode;
  /** The exact file, issue or component a wiki page must be about. */
  about?: string;
  /** The day the answer is for, YYYY-MM-DD: the decisions that held on it. */
  asOf?: string;
  /** Whether consented other projects are searched. */
  projects: boolean;
  /** Notices the readers add to the reply, such as a day no decision was recorded on. */
  notices: string[];
  /** The mirror checks of the call, shared by its phrasings. */
  mirrors: MirrorChecks;
  /** The query vector of the call: the first index search that asks for it embeds the query, and the others take the same vector. */
  queryVector?: () => Promise<Float32Array | null>;
}

export type RecallReader = (ctx: RecallContext) => Promise<RecallHit[]>;

/** The memory types of an entry; each is stored as a `type:<value>` tag. */
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface RecallArgs {
  query: string;
  scopes?: RecallScope[];
  limit?: number;
  workingDirectory?: string;
  /** Under OMC_MEMORY=1: wiki pages about this exact file, issue number or component. */
  about?: string;
  /** Under OMC_MEMORY=1: the decisions that held on this day, YYYY-MM-DD. */
  asOf?: string;
  /** Under OMC_MEMORY=1: refs of the hits already shown. They are left out, and every query word is required. */
  refine?: string[];
  /** Under OMC_MEMORY=1: whether consented other projects are searched. Default true. */
  projects?: boolean;
  /** Under OMC_MEMORY=1: up to four other phrasings of the query, in any language. Their hits are fused with the query's by reciprocal rank fusion. */
  phrasings?: string[];
  /** Under OMC_MEMORY=1: only entries of this type, the `type:<value>` tag of the entry. */
  type?: MemoryType;
  /** Under OMC_MEMORY=1: only entries that carry at least one of these tags, compared case-insensitively. An empty list names none. */
  tags?: string[];
}

export interface RecallOptions {
  /** Replaces the reader of a scope; the others keep the stores. Used by tests. */
  readers?: Partial<Record<RecallScope, RecallReader>>;
}

export interface RecallResult {
  hits: RankedRecallHit[];
  scopeErrors: RecallScope[];
  /** The reason OMC_MEMORY=1 refuses the call's directory (a foreign repository or a refused location), for each memory scope that reads nothing because of it. */
  refusals: Partial<Record<RecallScope, string>>;
  /** Edges of the wiki pages among the hits, as edge lines. Under OMC_MEMORY=1 only; they do not count against the limit. */
  neighbors: string[];
  /** Notices about the memory arguments, such as a day no decision was recorded on. */
  notices: string[];
}

type ScopeOutcome = { scope: RecallScope; kept: RankedRecallHit[]; failed: boolean; refusal?: string };

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

// The longest prefix of `text`, in whole characters, that holds at most `max` bytes.
function capBytes(text: string, max: number): string {
  let size = 0;
  let end = 0;
  for (const char of text) {
    const next = bytes(char);
    if (size + next > max) break;
    size += next;
    end += char.length;
  }
  return text.slice(0, end);
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Distinct folded words of a text, the unit of matching and of the threshold. */
function wordsOf(text: string): string[] {
  return [...new Set(tokensOf(foldText(text)))];
}

/** The text with the same words, in order, regardless of case, punctuation and spacing. */
function normalizedKey(text: string): string {
  return tokensOf(foldText(text)).join(' ');
}

/** Scripts written without spaces between words: a query word in them counts wherever it stands in the text. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * How many of the query words the text contains: a word of at most 2 characters as a whole word of the text, a longer one as the
 * start of a word, and a CJK word as a substring.
 */
function countWords(text: string, words: string[]): number {
  const folded = foldText(text);
  const tokens = tokensOf(folded);
  return words.filter((word) => {
    if (UNSPACED.test(word)) return folded.includes(word);
    return word.length <= 2 ? tokens.includes(word) : tokens.some((token) => token.startsWith(word));
  }).length;
}

/** The plain words of a stored value, one line per leaf; each object field is a line with its name, then its value. Numbers and booleans count as their text. */
function plainText(value: unknown): string {
  if (Array.isArray(value)) return value.map(plainText).join('\n');
  if (value && typeof value === 'object') return Object.entries(value).map(([key, item]) => `${key}\n${plainText(item)}`).join('\n');
  return value === null || value === undefined ? '' : String(value);
}

function leafStrings(value: unknown, path = ''): Array<{ ref: string; text: string }> {
  if (typeof value === 'string') return [{ ref: path || 'project-memory', text: value }];
  if (Array.isArray(value)) return value.flatMap((item, index) => leafStrings(item, `${path}[${index}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => {
      if (!path && PROJECT_MEMORY_METADATA.has(key)) return [];
      return leafStrings(item, path ? `${path}.${key}` : key);
    });
  }
  return [];
}

/** The query vector of the call, embedded by the first index search that asks for it: every index search of the call takes it from here. */
function queryVectorOf(ctx: RecallContext): () => Promise<Float32Array | null> {
  ctx.queryVector ??= sharedQueryVector(ctx.query, memoryEgress(ctx.workingDirectory || trustedDirectory(), ctx.memoryRoot));
  return ctx.queryVector;
}

/** Under OMC_MEMORY=1 a reply whose query vector was not computed says so, once; without it the reply is the same as before that notice. */
function noteQueryNotEmbedded(ctx: RecallContext, search: MemoryWikiSearch): void {
  if (!search.queryVectorFailed || !memorySwitch('memory', process.env)) return;
  if (!ctx.notices.includes(QUERY_NOT_EMBEDDED_NOTICE)) ctx.notices.push(QUERY_NOT_EMBEDDED_NOTICE);
}

/** Under OMC_MEMORY_SCOPE=project-tagged, a wiki reply whose library index did not answer says the library was not searched. */
function noteLibraryNotSearched(ctx: RecallContext, search: MemoryWikiSearch): void {
  if (!search.unanswered?.includes('global')) return;
  if (!ctx.notices.includes(LIBRARY_NOT_SEARCHED_NOTICE)) ctx.notices.push(LIBRARY_NOT_SEARCHED_NOTICE);
}

/**
 * The memory index answers for the given kinds in `root`, and for `scopes` when given; null when it cannot be used, so the keyword
 * reader runs instead.
 */
async function memoryIndexHits(
  ctx: RecallContext,
  kinds: MemoryKind[],
  scope: RecallScope,
  root: string,
  scopes?: MemoryScope[],
): Promise<RecallHit[] | null> {
  const search = await searchMemoryWiki(root, ctx.query, {
    kinds,
    scopes,
    limit: ctx.limit,
    mode: ctx.mode,
    egress: memoryEgress(ctx.workingDirectory || trustedDirectory(), root),
    queryVector: queryVectorOf(ctx),
  });
  if (!search) return null;
  noteQueryNotEmbedded(ctx, search);
  if (kinds.includes('wiki')) noteLibraryNotSearched(ctx, search);
  // The index admitted each hit by a query word or fragment and ordered it, so the reply keeps the hit as it is.
  return search.matches.map((match) => ({
    scope,
    ref: match.doc.id,
    text: `${match.doc.title}. ${match.preview.text}`,
    storeScore: match.score,
    label: match.doc.kind === 'native' ? 'claude-notes' : undefined,
    tags: match.doc.tags,
  }));
}

async function notepadReader(ctx: RecallContext): Promise<RecallHit[]> {
  // The index cuts a window out of the text, which can lose an opening private tag, so under OMC_PRIVATE_TAGS=1
  // the whole text is stripped here instead.
  const hidePrivate = memorySwitch('memory', process.env) && process.env.OMC_PRIVATE_TAGS === '1';
  if (!hidePrivate && memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['notepad'], 'notepad', ctx.memoryRoot);
    if (hits) return hits;
  }
  const content = readNotepad(ctx.memoryRoot) ?? '';
  const lines = (hidePrivate ? stripPrivate(content) : content).split('\n').map((line) => line.trim());
  return lines
    .map((text, index) => ({ scope: 'notepad' as const, ref: `notepad:line ${index + 1}`, text }))
    .filter((hit) => hit.text !== '' && !hit.text.startsWith('#'));
}

/**
 * The memory root of a call, resolved once: under OMC_MEMORY=1 the memory location of the directory, as the wiki tools resolve it (the
 * root project_memory_* writes to, so a note written in a linked worktree is read back), or the reason it is refused, a foreign
 * repository included, or the reason a directory in no project has none; otherwise the project root.
 */
function memoryRootOf(root: string, workingDirectory: string | undefined, noProject: NoProject | null): { ok: true; root: string } | { ok: false; reason: string } {
  if (!memorySwitch('memory', process.env)) return { ok: true, root };
  if (noProject !== null) return { ok: false, reason: NO_PROJECT_REASON[noProject.kind] };
  const resolved = resolveWikiRoot(workingDirectory);
  if (resolved.ok) return { ok: true, root: resolved.root };
  return { ok: false, reason: resolved.error instanceof MemoryLocationRefused ? resolved.error.reason : resolved.error.message };
}

/** The scopes that read the memory location: when it is refused, each of them reads nothing and names the reason. */
const MEMORY_SCOPES: ReadonlySet<RecallScope> = new Set(['notepad', 'project-memory', 'wiki']);

async function projectMemoryReader(ctx: RecallContext): Promise<RecallHit[]> {
  const memoryOn = memorySwitch('memory', process.env);
  const tier = memoryOn ? NOTES_TIER : undefined;
  if (!memoryOn && memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['note', 'directive', 'native'], 'project-memory', ctx.memoryRoot);
    if (hits) return hits.map((hit) => ({ ...hit, tier }));
  }
  // Without OMC_MEMORY=1 the stored memory is read from the project memory root of the project root, as before.
  const memory = await loadProjectMemory(memoryOn ? ctx.memoryRoot : resolveProjectMemoryRoot(ctx.root));
  // Under OMC_MEMORY=1 the notes and directives are not facts: they are read below as the wiki groups read them.
  const withoutEntries = memoryOn && memory ? { ...memory, customNotes: undefined, userDirectives: undefined } : memory;
  const stored = withoutEntries ? leafStrings(withoutEntries).map((leaf) => ({ scope: 'project-memory' as const, ref: leaf.ref, text: leaf.text, tier })) : [];
  // Under OMC_MEMORY=1 the notes and directives, and the Claude Code notes, are marked wikiCovered: recallSearch leaves them out when the wiki
  // scope answers, and keeps them when it does not. Without OMC_MEMORY=1 the Claude Code notes are read here, for when the index does not answer.
  const entries = memoryOn
    ? entryItemsOf(memory, ctx.memoryRoot, approvalsOf(ctx.memoryRoot, ctx).project, ctx.asOf).map((item) => entryHitOf(item, tier))
    : [];
  const notes = nativeMemoryDocs(ctx.memoryRoot).map((doc) => ({
    scope: 'project-memory' as const,
    ref: memoryOn ? encodeEntryRef({ kind: 'claude-note', id: doc.id }) : doc.id,
    text: `${doc.title}. ${doc.content}`,
    countText: `${doc.title}\n${doc.content}`,
    label: 'claude-notes',
    tier,
    tags: doc.tags,
    ...(memoryOn ? { wikiCovered: true as const } : {}),
  }));
  return [...stored, ...entries, ...notes];
}

/** A note or directive of the memory file as a project-memory hit, with the day and the approval the wiki groups show it with. */
function entryHitOf(item: MemoryItem, tier: number | undefined): RecallHit {
  return {
    scope: 'project-memory',
    ref: item.ref,
    text: item.text,
    tier,
    tags: item.rank?.tags,
    wikiCovered: true,
    date: item.candidate.date === '' ? undefined : item.candidate.date,
    approval: item.automatic ? 'automatic' : item.candidate.approved === false ? 'not-approved' : undefined,
  };
}

/** A wiki page, team entry or library page of the memory groups: its candidate for mergeMemoryResults and its hit. */
interface MemoryItem {
  /** The merge group the candidate belongs to. */
  scope: MemoryGroup['scope'];
  candidate: MemoryCandidate;
  /** The memory-rank.ts candidate that orders the items of a group. Absent for another project's result, which the search ranked. */
  rank?: MemoryRankCandidate;
  /** The ref of the hit: `wiki:<slug>`, `team:<slug>` or `global:<slug>`. */
  ref: string;
  text: string;
  /** The file the page mirrors, from its `mirror:` source; absent when it mirrors none. */
  mirror?: string;
  /** The files, issues and components the page is about. */
  about: readonly string[];
  /** Origin weight of the page (memory-index.ts); absent for another project's result, whose search weighted it already. */
  weight?: number;
  /** A learned note: shown without approval, and labelled automatic. */
  automatic?: true;
  /** The score another project's search gave the result. Absent for the other items, which memory-rank.ts scores. */
  score?: number;
  /** The tags another project's search gave the result. Absent for the other items, whose tags are on `rank`. */
  tags?: string[];
}

const slugOf = (id: string): string => id.replace(/\.md$/, '');
const dayOf = (text: string | undefined): string => /^\d{4}-\d{2}-\d{2}/.exec(text ?? '')?.[0] ?? '';

/** The key that names one candidate: its group, project, file name and branch. */
function keyOf(scope: string, project: string, id: string, branch: string | null): string {
  return [scope, project, id, branch ?? ''].join('\0');
}

/**
 * The items among `items` whose mirrored file is missing, checked against the project directory. Each entry is checked once per call: `checks`
 * keeps the state by ref, so another phrasing of the call reads the same answer. Only a missing file hides an entry.
 */
function missingMirrorsOf(items: readonly MemoryItem[], project: string, checks: MirrorChecks): Set<MemoryItem> {
  const missing = new Set<MemoryItem>();
  for (const item of items) {
    if (item.mirror === undefined) continue;
    let presence = checks.presence.get(item.ref);
    if (presence === undefined) {
      presence = mirrorPresence(item.mirror, project);
      checks.presence.set(item.ref, presence);
    }
    if (presence.state !== 'missing') continue;
    missing.add(item);
    checks.hidden.add(item.ref);
  }
  return missing;
}

/** The notice that counts the entries left out for a missing mirrored file, and names how to open them; none when nothing was left out. */
function hiddenNoticeOf(checks: MirrorChecks): string[] {
  const refs = [...checks.hidden];
  if (refs.length === 0) return [];
  const count = refs.length === 1 ? '1 entry' : `${refs.length} entries`;
  return [`${count} left out: the file each one mirrors is missing. memory_entry show id=<ref> gives the reason (${refs.join(', ')})`];
}

/** The state of a page. A lifecycle value this version does not know is never active, so such a page is never a result. */
function stateOf(page: WikiPage): MemoryState {
  if (hasUnknownLifecycle(page)) return 'unknown';
  return page.frontmatter.lifecycle ?? 'active';
}

/**
 * A wiki page as a memory item. `dated` ranks the page by the days it holds (as_of), so a page that starts after the day is left out;
 * otherwise the page is in force now, unless its end day has passed.
 */
function pageItem(
  page: WikiPage,
  path: string,
  where: {
    scope: 'project' | 'global';
    project: string;
    branch: string | null;
    state: MemoryState;
    dated: boolean;
    /** Whether the owner approved the text; null for a store that takes no approval. */
    consent: ApprovalCheck | null;
    /** Vector similarity of the query to the page, when the index gave one. */
    meaning?: number;
  },
  text?: string,
): MemoryItem {
  const fm = page.frontmatter;
  const day = dayOf(fm.valid_from ?? fm.created);
  const isGlobal = where.scope === 'global';
  const validUntil = dayOf(fm.valid_until);
  const validFrom = dayOf(fm.valid_from);
  const sha256 = existsSync(path) ? sha256Hex(readFileSync(path)) : sha256Hex(serializePage(page));
  const mirror = mirrorOf(fm.sources);
  return {
    scope: isGlobal ? 'global' : 'project',
    candidate: {
      id: page.filename,
      project: where.project,
      source: 'wiki',
      branch: where.branch,
      title: fm.title,
      date: day,
      origin: fm.origin ?? (fm.tags.includes('imported') ? 'imported' : fm.tags.includes('auto-captured') ? 'agent' : 'owner'),
      state: where.state,
      sha256,
      approved: where.consent === null ? null : where.consent(page.filename, sha256),
    },
    rank: {
      id: page.filename,
      project: isGlobal ? null : where.project,
      scope: isGlobal ? 'global' : 'project',
      kind: 'wiki',
      title: fm.title,
      aliases: fm.aliases ?? [],
      tags: fm.tags,
      body: page.content,
      created: EPOCH_DAY,
      ...(where.dated && validFrom !== '' ? { validFrom } : {}),
      ...(validUntil === '' ? {} : { validUntil }),
      ...(where.meaning === undefined ? {} : { meaning: where.meaning }),
    },
    ref: encodeEntryRef(where.branch !== null
      ? { kind: 'branch', branch: where.branch, slug: slugOf(page.filename) }
      : { kind: isGlobal ? 'library' : 'project', slug: slugOf(page.filename) }),
    text: text ?? `${fm.title}. ${page.content}`,
    about: fm.about ?? [],
    weight: originWeight(wikiOriginOf(fm)),
    ...(mirror === undefined ? {} : { mirror }),
  };
}

/**
 * A team entry as a memory item. Team entries keep no history, so a day asked about uses the day the entry starts.
 */
function teamItem(entry: TeamEntry, project: string, state: MemoryState, dated: boolean): MemoryItem {
  const day = dayOf(entry.validFrom);
  return {
    scope: 'team',
    candidate: {
      id: entry.id,
      project,
      source: 'team',
      branch: null,
      title: entry.title,
      date: day,
      origin: 'team',
      state,
      sha256: sha256Hex(readFileSync(entry.path)),
    },
    rank: {
      id: entry.id,
      project,
      scope: 'team',
      kind: 'wiki',
      title: entry.title,
      aliases: [],
      tags: entry.tags,
      body: entry.content,
      created: EPOCH_DAY,
      ...(dated && day !== '' ? { validFrom: day } : {}),
    },
    ref: encodeEntryRef({ kind: 'team', slug: slugOf(entry.id) }),
    text: `${entry.title}. ${entry.content}`,
    about: entry.about,
    weight: originWeight('stated'),
  };
}

/** Whether the owner approved an entry's text on this computer: the entry's identifier and the sha256 of its text. */
type ApprovalCheck = (entryId: string, sha256: string) => boolean;

/** The approval checks of this project and of the library. */
interface ApprovalChecks {
  project: ApprovalCheck;
  global: ApprovalCheck;
}

/**
 * The approval checks of this project and of the library. A store that cannot be read approves nothing, and the reply says why, so
 * its pages are labelled not-approved.
 */
function approvalsOf(project: string, ctx: RecallContext): ApprovalChecks {
  try {
    const approved = approvedHashesOf(project);
    return {
      project: (entryId, sha256) => approved.project.get(entryId) === sha256,
      global: (entryId, sha256) => approved.global.get(entryId) === sha256,
    };
  } catch (error) {
    const notice = `approvals not read: ${errorText(error)}`;
    if (!ctx.notices.includes(notice)) ctx.notices.push(notice);
    return { project: () => false, global: () => false };
  }
}

/** The items whose page is about the exact file, issue or component asked for; all of them when none is asked for. */
function aboutFilter(items: MemoryItem[], about: string | undefined): MemoryItem[] {
  if (about === undefined) return items;
  return items.filter((item) => item.about.includes(about));
}

/** Without refine the ranking decides; with refine only the items that hold every query word are kept. */
function wordsFilter(items: MemoryItem[], mode: MemoryMatchMode, words: string[]): MemoryItem[] {
  if (mode !== 'all') return items;
  return items.filter((item) => countWords(item.text, words) === words.length);
}

/**
 * A Claude Code note of this project as a memory item. Its day is the day it was written. The owner approves no note, so it has no
 * approval state.
 */
function noteItem(doc: MemoryDoc, project: string): MemoryItem {
  const day = new Date(doc.updatedAt).toISOString().slice(0, 10);
  return {
    scope: 'project',
    candidate: {
      id: doc.id.replace(/^native:/, ''),
      project,
      source: 'native',
      branch: null,
      title: doc.title,
      date: day,
      origin: 'agent',
      state: 'active',
      sha256: doc.sha256,
    },
    rank: {
      id: doc.id,
      project,
      scope: 'project',
      kind: 'claude',
      title: doc.title,
      aliases: [],
      tags: [],
      body: doc.content,
      created: day,
    },
    ref: encodeEntryRef({ kind: 'claude-note', id: doc.id }),
    text: `${doc.title}. ${doc.content}`,
    about: [],
    weight: originWeight(doc.origin),
  };
}

/** The day of an epoch-millisecond time, YYYY-MM-DD in UTC; empty when the value is not a time. */
const dayOfTime = (time: unknown): string => {
  if (typeof time !== 'number' || !Number.isFinite(new Date(time).getTime())) return '';
  return new Date(time).toISOString().slice(0, 10);
};

/**
 * A project note as a memory item. A note that isAutomaticNote names needs no approval and is labelled automatic; any other note needs the
 * owner's approval of its text. Null when the note has no text.
 */
function noteItemOf(note: CustomNote | undefined, project: string, consent: ApprovalCheck, meaning?: number): MemoryItem | null {
  if (note === undefined || typeof note.content !== 'string') return null;
  const automatic = isAutomaticNote(note);
  const { entryId, sha256 } = approvableOf({ kind: 'note', note });
  const title = typeof note.category === 'string' && note.category !== '' ? note.category : 'uncategorized';
  return entryItem({
    kind: 'note',
    id: entryId,
    sha256,
    title,
    text: `${title}. ${note.content}`,
    tags: [title],
    day: dayOfTime(note.timestamp),
    inferred: note.source === 'learned',
    automatic,
  }, project, consent, meaning);
}

/**
 * A project directive as a memory item, approved by its identifier and the sha256 of its text. Null when it has no text. Its end day is kept
 * only for a day asked about (as_of): without one, the directive is in force until its end time, which the index and entryItemsOf check.
 */
function directiveItemOf(directive: UserDirective | undefined, project: string, consent: ApprovalCheck, meaning?: number, asOf?: string): MemoryItem | null {
  if (directive === undefined || typeof directive.directive !== 'string') return null;
  const { entryId, sha256 } = approvableOf({ kind: 'directive', directive });
  // The approval holds the directive's text alone, so the context, which the owner did not approve, is not shown.
  return entryItem({
    kind: 'directive',
    id: entryId,
    sha256,
    title: directive.directive,
    text: directive.directive,
    tags: [],
    day: dayOfTime(directive.timestamp),
    validUntil: asOf === undefined ? undefined : dayOfTime(directive.expiresAt) || undefined,
    inferred: directive.source === 'inferred',
    automatic: false,
  }, project, consent, meaning);
}

/** The fields of a project note or directive that its memory item is made from. */
interface EntryFields {
  kind: 'note' | 'directive';
  /** The approvable identifier: noteId or directiveId. */
  id: string;
  /** The sha256 of the text the approval holds for. */
  sha256: string;
  title: string;
  text: string;
  tags: string[];
  /** The day it was written, YYYY-MM-DD; empty when not known. */
  day: string;
  validUntil?: string;
  /** Written by the assistant (a learned note or an inferred directive), so the owner's approval is not asked for. */
  inferred: boolean;
  /** Shown without approval and labelled automatic. */
  automatic: boolean;
}

function entryItem(fields: EntryFields, project: string, consent: ApprovalCheck, meaning: number | undefined): MemoryItem {
  return {
    scope: 'project',
    candidate: {
      id: fields.id,
      project,
      source: 'wiki',
      branch: null,
      title: fields.title,
      date: fields.day,
      origin: fields.inferred ? 'agent' : 'owner',
      state: 'active',
      sha256: fields.sha256,
      approved: fields.automatic ? null : consent(fields.id, fields.sha256),
    },
    rank: {
      id: fields.id,
      project,
      scope: 'project',
      kind: fields.kind,
      title: fields.title,
      aliases: [],
      tags: fields.tags,
      body: fields.text,
      created: fields.day === '' ? EPOCH_DAY : fields.day,
      ...(fields.validUntil === undefined ? {} : { validUntil: fields.validUntil }),
      ...(meaning === undefined ? {} : { meaning }),
    },
    ref: encodeEntryRef({ kind: fields.kind, id: fields.id }),
    text: fields.text,
    about: [],
    weight: originWeight(fields.inferred ? 'inferred' : 'stated'),
    ...(fields.automatic ? { automatic: true } : {}),
  };
}

/**
 * The project's notes and directives as memory items, for reading them from the memory file (the index answers for them when it can).
 * With a day asked about, a note written after that day is left out, and so is a directive that started after it or had ended by it.
 */
function entryItemsOf(memory: ProjectMemory | null, project: string, consent: ApprovalCheck, asOf: string | undefined): MemoryItem[] {
  if (memory === null) return [];
  const notes = memory.customNotes.flatMap((note): MemoryItem[] => {
    // A moved note is left out while its text is the one moved (isServedByPage), whatever state its wiki page is in; an active page finds it in the wiki scope.
    if (isServedByPage(project, note)) return [];
    const item = noteItemOf(note, project, consent);
    if (item === null || (asOf !== undefined && item.candidate.date > asOf)) return [];
    return [item];
  });
  const now = Date.now();
  const directives = memory.userDirectives.flatMap((directive): MemoryItem[] => {
    // Without a day asked about, a directive whose end time has passed is not in force.
    if (asOf === undefined && !isDirectiveActive(directive, now)) return [];
    const item = directiveItemOf(directive, project, consent, undefined, asOf);
    if (item === null) return [];
    // A directive that ended on or before the day asked about is not in force on it, as memory-rank.ts has it.
    const ended = item.rank?.validUntil;
    if (asOf !== undefined && (item.candidate.date > asOf || (ended !== undefined && ended <= asOf))) return [];
    return [item];
  });
  return [...notes, ...directives];
}

/**
 * The items the memory index returns for this project and the library in one search, so the query is embedded once: the project's
 * pages, notes and directives, and the library's pages. Each page is read again from its file, and each note or directive is taken from
 * the memory file, where the index keeps it under its position. Null when the index cannot answer, and the files are read instead.
 */
async function indexedItems(
  ctx: RecallContext,
  project: string,
  library: GlobalWiki,
  approvals: ApprovalChecks,
  memory: ProjectMemory | null,
): Promise<{ items: MemoryItem[]; meaningMin: number | null; unanswered: MemoryScope[] } | null> {
  const search = await searchMemoryWiki(ctx.memoryRoot, ctx.query, {
    kinds: ['wiki', 'note', 'directive'],
    scopes: ['project', 'global'],
    mode: ctx.mode,
    limit: ctx.limit,
    egress: memoryEgress(ctx.workingDirectory || trustedDirectory(), ctx.memoryRoot),
    queryVector: queryVectorOf(ctx),
  });
  if (!search) return null;
  noteQueryNotEmbedded(ctx, search);
  const items = search.matches.flatMap((match: MemoryWikiMatch): MemoryItem[] => {
    const item = indexedItemOf(match, project, library, approvals, memory);
    if (item === null) return [];
    // The index's utility factor (OMC_MEMORY_UTILITY=1) stays in the score that memory-rank.ts orders by.
    return [{ ...item, weight: (item.weight ?? 1) * (match.factor ?? 1) }];
  });
  return { items, meaningMin: search.meaningMin, unanswered: search.unanswered ?? [] };
}

/**
 * The note or directive of the memory file that an index document names. Its key is kind:timestamp:position: the entry at the position is
 * taken when its timestamp still matches or is not a number (the index keys such an entry by the file's modification time), else the entry
 * with that timestamp, so an index of an older file never answers with another entry.
 */
function entryAtKey<T extends { timestamp?: number }>(list: readonly T[], key: string): T | undefined {
  const [, stamp = '', position = ''] = key.split(':');
  const atPosition = list[Number(position)];
  if (atPosition !== undefined && (typeof atPosition.timestamp !== 'number' || String(atPosition.timestamp) === stamp)) return atPosition;
  return list.find((entry) => String(entry.timestamp) === stamp);
}

/** One match of the memory index as a memory item; null when the item is no longer a result. */
function indexedItemOf(
  match: MemoryWikiMatch,
  project: string,
  library: GlobalWiki,
  approvals: ApprovalChecks,
  memory: ProjectMemory | null,
): MemoryItem | null {
  const { doc } = match;
  if (doc.kind === 'note' || doc.kind === 'directive') {
    if (memory === null) return null;
    return doc.kind === 'note'
      ? noteItemOf(entryAtKey(memory.customNotes, doc.key), project, approvals.project, match.meaning)
      : directiveItemOf(entryAtKey(memory.userDirectives, doc.key), project, approvals.project, match.meaning);
  }
  // The index holds active pages only. The page is read again for its fields; the similarity the index gave it ranks it.
  const page = readPageFile(doc.path, basename(doc.path));
  if (page === null || !isActivePage(page)) return null;
  const global = doc.scope === 'global';
  return pageItem(page, doc.path, {
    scope: doc.scope,
    project: global ? library.wikiDir : project,
    branch: null,
    state: 'active',
    dated: false,
    consent: global ? approvals.global : approvals.project,
    meaning: match.meaning,
  });
}

/**
 * The wiki of a linked worktree, read where it is: under OMC_MEMORY=1 the memory root is the main checkout's, so the worktree's own
 * `.omc/wiki` is read here, labelled with its branch. Null when the directory is not a linked worktree, and when its wiki is the
 * memory wiki, which is read already.
 */
function branchWikiOf(workingDirectory: string | undefined, memoryRoot: string): { wiki: GlobalWiki; name: string } | null {
  const resolution = resolveWorkingDirectoryOrLinkedWorktree(workingDirectory);
  if (resolution.status !== 'ok' || !isLinkedWorktree(resolution.root)) return null;
  // A wiki of its own directory: the reads do not go through the memory location, which would give the main checkout's wiki.
  const wiki: GlobalWiki = { wikiDir: join(getOmcRoot(resolution.root), 'wiki'), project: resolution.root };
  if (sameCanonicalPath(wiki.wikiDir, getWikiDir(memoryRoot))) return null;
  return { wiki, name: branchNameOf(resolution.root) };
}

/**
 * The memory groups of a wiki query under OMC_MEMORY=1: this project's pages, notes and directives, the branch wiki, its Claude Code notes,
 * the team folder and the global library are ranked together by rankMemory, then merged by mergeMemoryResults, with other consented
 * projects last. A note or directive without the owner's approval is labelled not-approved; a learned note is labelled automatic. Pages that are superseded or
 * withdrawn, or of a lifecycle this version does not know, or that did not hold on the day asked about, are not results; they are passed
 * in only to hide their copies in the other groups. A team copy of one of this project's own pages is not a result either, in any state:
 * the page is the source of truth. Without the index the active pages are ranked from their files.
 */
async function memoryWikiHits(ctx: RecallContext): Promise<RecallHit[]> {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const words = wordsOf(ctx.query);
  const project = ctx.memoryRoot;
  const library = globalWikiOf(project);
  const asOf = ctx.asOf;
  const dated = asOf !== undefined;
  const indexOn = !dated && memoryIndexEnabled();
  const approvals = approvalsOf(project, ctx);
  const memory = await loadProjectMemory(project);
  // One index search answers for this project's pages, notes and directives and for the library's pages; null when it cannot, and the
  // files are read instead. Not used for a day asked about, which the index does not date.
  const indexed = indexOn ? await indexedItems(ctx, project, library, approvals, memory) : null;
  // The similarity floor of the index, when it answered: memory-rank.ts admits an indexed page by similarity alone at this floor.
  const meaningMin: number | null = indexed?.meaningMin ?? null;

  // This project: the pages in force now, or the pages that held on the day asked about.
  const own: MemoryItem[] = [];
  const hidden: MemoryItem[] = [];
  const pages = readAllPages(project);
  if (asOf === undefined) {
    const dir = getWikiDir(project);
    for (const page of pages) {
      if (!isActivePage(page)) {
        hidden.push(pageItem(page, join(dir, page.filename), { scope: 'project', project, branch: null, state: stateOf(page), dated: false, consent: approvals.project }));
      }
    }
    if (indexed !== null) {
      own.push(...aboutFilter(indexed.items.filter((item) => item.scope === 'project'), ctx.about));
    } else {
      const active = pages.filter(isActivePage).map((page) => pageItem(page, join(dir, page.filename), { scope: 'project', project, branch: null, state: 'active', dated: false, consent: approvals.project }));
      own.push(...wordsFilter(aboutFilter(active, ctx.about), ctx.mode, words));
    }
  } else {
    const past = entriesAt(project, asOf);
    // A day whose history is folded out is not known to be empty, so the notice about the history replaces the one about no decision.
    if (!past.recorded && past.notRetained.length === 0) ctx.notices.push(`as_of: no decision was recorded on or before ${asOf}`);
    if (past.notRetained.length > 0) ctx.notices.push(`as_of: the history of ${asOf} is no longer kept for ${past.notRetained.length} page(s)`);
    if (past.unreadable.length > 0) ctx.notices.push(`as_of: ${past.unreadable.length} page(s) could not be read`);
    const dir = getWikiDir(project);
    const heldFilenames = new Set(past.entries.map((page) => page.filename));
    // A page that did not hold on the day is not shown; it hides its copies in the other groups as a superseded page does now.
    for (const page of pages) {
      if (heldFilenames.has(page.filename)) continue;
      const state = stateOf(page);
      hidden.push(pageItem(page, join(dir, page.filename), { scope: 'project', project, branch: null, state: state === 'active' ? 'superseded' : state, dated: true, consent: approvals.project }));
    }
    const held = past.entries.map((page) => pageItem(page, join(dir, page.filename), { scope: 'project', project, branch: null, state: hasUnknownLifecycle(page) ? 'unknown' : 'active', dated: true, consent: approvals.project }));
    own.push(...wordsFilter(aboutFilter(held, ctx.about), ctx.mode, words));
  }

  // The wiki of a linked worktree, labelled with its branch, for the days in force now.
  const branch = dated ? null : branchWikiOf(ctx.workingDirectory, project);
  const branchAll: MemoryItem[] = [];
  if (branch !== null) {
    for (const page of readAllPages(branch.wiki)) {
      branchAll.push(pageItem(page, join(branch.wiki.wikiDir, page.filename), { scope: 'project', project, branch: branch.name, state: stateOf(page), dated: false, consent: approvals.project }));
    }
  }
  const branchHidden = branchAll.filter((item) => item.candidate.state !== 'active');
  const branchActive = wordsFilter(aboutFilter(branchAll.filter((item) => item.candidate.state === 'active'), ctx.about), ctx.mode, words);

  // The team folder: copies of other people's entries. Copies of this project's own pages are left out before ranking, whatever their
  // state, since the page is the source of truth. Only active copies are ranked. Keys that cannot be read name the folder and skip it.
  const ownIds = new Set<string>();
  for (const page of pages) {
    ownIds.add(page.filename);
    for (const name of page.frontmatter.merged_from ?? []) ownIds.add(name);
  }
  let teamEntries: TeamEntry[];
  try {
    teamEntries = readOtherTeamEntries(project, ownIds);
  } catch (error) {
    if (!(error instanceof TeamKeysError)) throw error;
    ctx.notices.push(`team copies not searched: ${error.message}`);
    teamEntries = [];
  }
  const teamAll = teamEntries.map((entry) => teamItem(entry, project, entry.lifecycle, dated));
  const teamActive = wordsFilter(aboutFilter(teamAll.filter((item) => item.candidate.state === 'active'), ctx.about), ctx.mode, words);

  // The global library, read-only, in force now or on the day asked about. Its files are read when the index did not answer for it,
  // even when the project index did.
  let globalActive: MemoryItem[];
  if (indexed !== null && !indexed.unanswered.includes('global')) {
    globalActive = aboutFilter(indexed.items.filter((item) => item.scope === 'global'), ctx.about);
  } else {
    const dir = getWikiDir(library);
    const active = readAllPages(library).filter(isActivePage).map((page) => pageItem(page, join(dir, page.filename), { scope: 'global', project: library.wikiDir, branch: null, state: 'active', dated, consent: approvals.global }));
    globalActive = wordsFilter(aboutFilter(active, ctx.about), ctx.mode, words);
  }

  // Other consented projects: they are left out for a day and for a question about one file.
  const other = await otherProjectItemsOf(ctx, now, dated);

  // The notes and directives of this project, when the index did not answer, and the Claude Code notes: ranked with the rest, as the
  // notes that memory-rank.ts admits. The index ranks its own notes and directives with the pages.
  const entries = indexed === null ? entryItemsOf(memory, project, approvals.project, asOf) : [];
  const notesActive = wordsFilter(aboutFilter([...entries, ...nativeMemoryDocs(project).map((doc) => noteItem(doc, project))], ctx.about), ctx.mode, words);

  // One ranking for the candidates of this project, its branch, its notes, the team and the library: memory-rank.ts admits and orders
  // them, and an indexed page carries its similarity. The origin weight, and the score another project's search gave, are applied here.
  const ranking = [...own, ...branchActive, ...notesActive, ...teamActive, ...globalActive];
  const hitOf = scoresOf({ text: ctx.query, project, today, ...(asOf === undefined ? {} : { asOf }), ...(meaningMin === null ? {} : { meaningMin }) }, ranking, other);
  // The candidates the merge shows are the ones the ranking admitted, with their score, and not an entry whose mirrored file is missing.
  // Hidden pages are passed only to hide their copies.
  const missing = missingMirrorsOf(ranking.filter((item) => hitOf.has(item)), project, ctx.mirrors);
  const shownOf = (list: readonly MemoryItem[]): MemoryCandidate[] => list.flatMap((item) => {
    const hit = hitOf.get(item);
    return hit === undefined || missing.has(item) ? [] : [{ ...item.candidate, score: hit.score, byWords: hit.byWords }];
  });
  const hiddenOf = (list: readonly MemoryItem[]): MemoryCandidate[] => list.map((item) => item.candidate);

  const items = [...own, ...branchActive, ...notesActive, ...hidden, ...branchHidden, ...teamActive, ...globalActive, ...other];
  const groups: MemoryGroup[] = [
    { scope: 'project', entries: [...shownOf([...own, ...branchActive, ...notesActive]), ...hiddenOf([...hidden, ...branchHidden])] },
    { scope: 'team', entries: shownOf(teamActive) },
    { scope: 'global', entries: shownOf(globalActive) },
    ...consentedGroupsOf(other, shownOf),
  ];
  return mergedHitsOf(items, groups);
}

/**
 * The other consented projects' results as memory items: none for a day, or for a question about one file. A wiki page of another project
 * is opened as `other:`; a note of a consented notes folder as `notes:`. The notes of the home directory's folder are scope global.
 */
async function otherProjectItemsOf(ctx: RecallContext, now: number, dated: boolean): Promise<MemoryItem[]> {
  if (!ctx.projects || dated || ctx.about !== undefined) return [];
  const search = await searchConsentedProjects(ctx.query, { currentDirectory: ctx.workingDirectory || ctx.root, now, mode: ctx.mode });
  if (!search.otherProjectsSearched) ctx.notices.push('other projects: not searched');
  const skipped = new Set(search.skipped.map(({ name, reason }) => `other projects: ${name} skipped, memory location refused: ${reason}`));
  ctx.notices.push(...skipped);
  const itemsOf = (scope: MemoryGroup['scope'], entries: readonly MemoryCandidate[]): MemoryItem[] => entries.flatMap((candidate): MemoryItem[] => {
    const hit = search.hits.get(otherHitKey(candidate.project, candidate.id));
    if (hit === undefined) return [];
    const ref = candidate.source === 'native'
      ? encodeEntryRef({ kind: 'notes', folder: candidate.project, id: candidate.id })
      : encodeEntryRef({ kind: 'other', project: candidate.project, slug: slugOf(candidate.id) });
    return [{ scope, candidate, ref, text: hit.text, about: [], score: hit.score, tags: hit.tags }];
  });
  return [...itemsOf('other-project', search.group.entries), ...itemsOf('global', search.library.entries)];
}

/** The groups of the other consented projects, and of the home directory's notes, which the library places. */
function consentedGroupsOf(items: readonly MemoryItem[], shownOf: (list: readonly MemoryItem[]) => MemoryCandidate[]): MemoryGroup[] {
  return [
    { scope: 'other-project', entries: shownOf(items.filter((item) => item.scope === 'other-project')) },
    { scope: 'global', entries: shownOf(items.filter((item) => item.scope === 'global')) },
  ];
}

/**
 * The score and the word match of each item the ranking admits: memory-rank.ts ranks the candidates of `ranking`, weighted by their origin;
 * an item of `other` keeps the score its own project's search gave it.
 */
function scoresOf(query: MemoryRankQuery, ranking: readonly MemoryItem[], other: readonly MemoryItem[]): Map<MemoryItem, { score: number; byWords: boolean }> {
  const byRank = new Map<MemoryRankCandidate, MemoryItem>();
  for (const item of ranking) if (item.rank) byRank.set(item.rank, item);
  const scores = new Map<MemoryItem, { score: number; byWords: boolean }>();
  for (const hit of rankMemory(query, [...byRank.keys()])) {
    const item = byRank.get(hit.candidate);
    if (item !== undefined) scores.set(item, { score: hit.score * (item.weight ?? 1), byWords: hit.byWords });
  }
  for (const item of other) scores.set(item, { score: item.score ?? 0, byWords: true });
  return scores;
}

/** The merged hits of the groups: each result takes its hit from the item with the same group, project, file name and branch. */
function mergedHitsOf(items: readonly MemoryItem[], groups: readonly MemoryGroup[]): RecallHit[] {
  const byKey = new Map(items.map((item): [string, MemoryItem] => [
    keyOf(item.scope, item.candidate.project, item.candidate.id, item.candidate.branch),
    item,
  ]));
  return mergeMemoryResults(groups, items.length).flatMap((result, order): RecallHit[] => {
    const item = byKey.get(keyOf(result.scope, result.project, result.id, result.branch));
    if (item === undefined) return [];
    return [{
      scope: 'wiki',
      ref: item.ref,
      text: item.text,
      storeScore: result.score ?? 0,
      label: result.label,
      tags: item.rank?.tags ?? item.tags,
      tier: result.scope === 'other-project' ? OTHER_PROJECT_TIER : undefined,
      order,
      date: result.date === '' ? undefined : result.date,
      approval: item.automatic ? 'automatic' : result.approved === false ? 'not-approved' : undefined,
    }];
  });
}

/**
 * Whether the owner approved a library page on this computer. Only the library's approvals are read: the project of the directory is not
 * resolved. A store that cannot be read approves nothing, and the reply says why.
 */
function libraryApprovalOf(ctx: RecallContext): ApprovalCheck {
  try {
    const approved = approvedHashesUnder(GLOBAL_STORAGE_KEY);
    return (entryId, sha256) => approved.get(entryId) === sha256;
  } catch (error) {
    const notice = `approvals not read: ${errorText(error)}`;
    if (!ctx.notices.includes(notice)) ctx.notices.push(notice);
    return () => false;
  }
}

/**
 * The wiki of a home directory or a filesystem root under OMC_MEMORY=1: the global library alone, and the other consented projects as in a project.
 * The directory's own pages, notes, branch wiki and team copies are not read, and neither are its approvals. The library is read from the
 * directory the call names, which the library's writes use; reads apply no blacklist.
 */
async function libraryWikiHits(ctx: RecallContext, noProject: NoProject): Promise<RecallHit[]> {
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const words = wordsOf(ctx.query);
  const dated = ctx.asOf !== undefined;
  const library = globalWikiOf(noProject.dir);
  const consent = libraryApprovalOf(ctx);
  // The library index answers when it can; null when it cannot, and the library's files are read instead. Not used for a day asked about,
  // which the index does not date.
  const search = !dated && memoryIndexEnabled()
    ? await searchGlobalLibrary(ctx.query, {
      mode: ctx.mode,
      limit: ctx.limit,
      egress: memoryEgress(ctx.workingDirectory || trustedDirectory(), ctx.memoryRoot),
      queryVector: queryVectorOf(ctx),
    })
    : null;
  if (search !== null) noteQueryNotEmbedded(ctx, search);
  const meaningMin: number | null = search?.meaningMin ?? null;
  let globalActive: MemoryItem[];
  if (search !== null) {
    globalActive = aboutFilter(search.matches.flatMap((match): MemoryItem[] => {
      const item = indexedItemOf(match, noProject.dir, library, { project: () => false, global: consent }, null);
      // The index's utility factor (OMC_MEMORY_UTILITY=1) stays in the score that memory-rank.ts orders by.
      return item === null ? [] : [{ ...item, weight: (item.weight ?? 1) * (match.factor ?? 1) }];
    }), ctx.about);
  } else {
    const dir = getWikiDir(library);
    const active = readAllPages(library).filter(isActivePage).map((page) => pageItem(page, join(dir, page.filename), { scope: 'global', project: library.wikiDir, branch: null, state: 'active', dated, consent }));
    globalActive = wordsFilter(aboutFilter(active, ctx.about), ctx.mode, words);
  }

  const other = await otherProjectItemsOf(ctx, now, dated);
  const hitOf = scoresOf({ text: ctx.query, project: null, today, ...(ctx.asOf === undefined ? {} : { asOf: ctx.asOf }), ...(meaningMin === null ? {} : { meaningMin }) }, globalActive, other);
  const shownOf = (list: readonly MemoryItem[]): MemoryCandidate[] => list.flatMap((item) => {
    const hit = hitOf.get(item);
    return hit === undefined ? [] : [{ ...item.candidate, score: hit.score, byWords: hit.byWords }];
  });
  const groups: MemoryGroup[] = [
    { scope: 'global', entries: shownOf(globalActive) },
    ...consentedGroupsOf(other, shownOf),
  ];
  return mergedHitsOf([...globalActive, ...other], groups);
}

async function wikiReader(ctx: RecallContext): Promise<RecallHit[]> {
  // In no project the library alone is read: the project's pages, notes and branch wiki are not.
  if (ctx.noProject !== null) return libraryWikiHits(ctx, ctx.noProject);
  // Under OMC_MEMORY=1 the wiki is read as the memory groups: this project, its branch, its notes, the team, the library and other projects.
  if (memorySwitch('memory', process.env)) return memoryWikiHits(ctx);
  if (memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['wiki'], 'wiki', ctx.memoryRoot);
    if (hits) return hits;
  }
  const resolved = resolveWikiRoot(ctx.workingDirectory);
  if (!resolved.ok) throw resolved.error;
  return queryWiki(resolved.root, ctx.query, { limit: ctx.limit }).map((match) => ({
    scope: 'wiki' as const,
    ref: `wiki:${match.page.filename.replace(/\.md$/, '')}`,
    tags: match.page.frontmatter.tags,
    text: `${match.page.frontmatter.title}. ${match.snippet}`,
    countText: `${match.page.frontmatter.title}\n${match.page.content}`,
  }));
}

async function sharedMemoryReader(ctx: RecallContext): Promise<RecallHit[]> {
  if (!isSharedMemoryEnabled()) return [];
  const hits: RecallHit[] = [];
  for (const namespace of listNamespaces(ctx.root)) {
    for (const item of listEntries(namespace, ctx.root)) {
      const entry = readEntry(namespace, item.key, ctx.root);
      if (entry) {
        hits.push({
          scope: 'shared-memory',
          ref: `shared-memory:${namespace}/${item.key}`,
          text: `${item.key}: ${JSON.stringify(entry.value)}`,
          countText: `${item.key}\n${plainText(entry.value)}`,
        });
      }
    }
  }
  return hits;
}

async function outputsReader(ctx: RecallContext): Promise<RecallHit[]> {
  const store = openStore(OUTPUT_INDEX_NAME, {
    stateRoot: getOmcRoot(validateWorkingDirectoryOrLinkedWorktree(ctx.workingDirectory)),
    retentionDays: OUTPUT_RETENTION_DAYS,
  });
  if (!store) throw new Error(ftsStoreUnavailableReason() ?? 'the output index is unavailable');
  try {
    // The index matched these hits with its own rules (stems, substrings, any word), so they are not filtered again; the score is
    // the literal share of the query words.
    const words = wordsOf(ctx.query);
    return searchOutputs(store, ctx.query, { limit: ctx.limit }).map((hit) => ({
      scope: 'outputs' as const,
      ref: `output:${hit.sha}`,
      text: hit.text,
      storeScore: countWords(hit.text, words) / words.length,
    }));
  } finally {
    closeStore(store);
  }
}

async function sessionsReader(ctx: RecallContext): Promise<RecallHit[]> {
  // The history skips the recall_search calls and replies (RECALL_CALL) before it counts its matches. Like session_search, it leaves
  // out the off-record sessions and masks the text of the others before a match is taken from it. Under OMC_MEMORY=1 it also reads the
  // archived transcripts and the observer's summaries of the project (see searchSessionHistory).
  const report = await searchSessionHistory(
    {
      query: ctx.query,
      limit: ctx.limit,
      workingDirectory: ctx.root,
      skipOffRecord: true,
      maskText: maskSessionText,
      includeArchived: memorySwitch('memory', process.env),
    },
    (text) => RECALL_CALL.test(text),
  );
  // The history keeps only the entries that hold every query word or the phrase, so each hit has all of them.
  return report.results
    .map((result) => ({ scope: 'sessions' as const, ref: `session:${result.sessionId}`, text: result.excerpt, storeScore: 1, fragment: sessionFragmentOf(result) }));
}

const DEFAULT_READERS: Record<RecallScope, RecallReader> = {
  notepad: notepadReader,
  'project-memory': projectMemoryReader,
  wiki: wikiReader,
  'shared-memory': sharedMemoryReader,
  outputs: outputsReader,
  sessions: sessionsReader,
};

/**
 * Runs one reader; rejects when it throws or its async part does not answer within RECALL_SCOPE_TIMEOUT_MS. A synchronous read
 * is not cut off: it returns when it ends, and a read that was cut off keeps running in the background.
 */
async function runScope(reader: RecallReader, ctx: RecallContext): Promise<RecallHit[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${RECALL_SCOPE_TIMEOUT_MS} ms`)), RECALL_SCOPE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([reader(ctx), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The order of a hit: its order class when it has one, else its scope's rank, except an output hit below half of the query words, which comes last. */
function rankOf(hit: RankedRecallHit): number {
  if (hit.tier !== undefined) return hit.tier;
  return hit.scope === 'outputs' && hit.score < 0.5 ? OUTPUT_LOW_RANK : SCOPE_RANK[hit.scope];
}

/** Edge lines of the wiki pages of this project among the hits, as neighborsOf names them. */
function neighborLines(memoryRoot: string, hits: RankedRecallHit[]): string[] {
  const lines = new Set<string>();
  for (const hit of hits) {
    const ref = hit.scope === 'wiki' && hit.label === 'project' ? parseEntryRef(hit.ref) : null;
    if (ref?.kind !== 'project') continue;
    for (const edge of neighborsOf(memoryRoot, pageFileOf(ref.slug))) lines.add(edgeLine(edge));
  }
  return [...lines].slice(0, NEIGHBOR_MAX_LINES);
}

/** One search of the chosen scopes for one phrasing: its hits in order, without the limit, with its notices, refusals and scope errors. */
interface PhrasingRun {
  hits: RankedRecallHit[];
  scopeErrors: RecallScope[];
  refusals: Partial<Record<RecallScope, string>>;
  notices: string[];
  memoryRoot: string;
}

/**
 * Searches the chosen scopes in parallel for one query and merges the answers: a keyword hit needs at least half of the query words (all of them
 * with refine), project scopes come first, and a text found twice keeps its first (highest-ranked) hit.
 * Throws when the query has no words.
 */
async function searchPhrasing(args: RecallArgs, options: RecallOptions, mirrors: MirrorChecks): Promise<PhrasingRun> {
  const queryWords = wordsOf(args.query);
  if (queryWords.length === 0) throw new Error('the query has no words to match');
  const root = validateWorkingDirectory(args.workingDirectory);
  const limit = args.limit ?? DEFAULT_LIMIT;
  // The memory arguments act only under OMC_MEMORY=1; without it the search is the same as before they existed.
  const memoryOn = memorySwitch('memory', process.env);
  const about = memoryOn ? args.about : undefined;
  const asOf = memoryOn ? args.asOf : undefined;
  const refine = memoryOn ? args.refine : undefined;
  const projects = memoryOn ? (args.projects ?? true) : false;
  const requested = [...new Set(args.scopes ?? RECALL_SCOPES)];
  // A page's `about` is set on wiki pages only, so with `about` only the wiki scope can answer.
  const scopes = about === undefined ? requested : requested.filter((scope) => scope === 'wiki');
  const readers = { ...DEFAULT_READERS, ...options.readers };
  // Only a home directory or a filesystem root is in no project. A folder outside git is read as a project: its own memory, and the library.
  const found = noProjectOf(args.workingDirectory);
  const noProject = found?.kind === 'home' ? found : null;
  const memory = memoryRootOf(root, args.workingDirectory, noProject);
  const notices: string[] = [];
  // In no project the project memory is not searched, and the wiki scope reads the library alone: the reply says why.
  if (noProject !== null && scopes.includes('wiki')) notices.push(`project memory not searched: ${NO_PROJECT_REASON[noProject.kind]}`);
  const ctx: RecallContext = {
    root,
    memoryRoot: noProject?.dir ?? (memory.ok ? memory.root : root),
    noProject,
    workingDirectory: args.workingDirectory,
    query: args.query,
    limit: Math.min(limit * STORE_FETCH_FACTOR, STORE_FETCH_MAX),
    mode: refine === undefined ? 'any' : 'all',
    about,
    asOf,
    projects,
    notices,
    mirrors,
  };
  const minimum = refine === undefined ? Math.ceil(queryWords.length / 2) : queryWords.length;

  const outcomes = await Promise.all(scopes.map(async (scope): Promise<ScopeOutcome> => {
    // The wiki scope of a directory in no project reads the library, so it is not refused with the project memory.
    if (!memory.ok && MEMORY_SCOPES.has(scope) && !(scope === 'wiki' && noProject !== null)) return { scope, kept: [], failed: true, refusal: memory.reason };
    try {
      const hits = await runScope(readers[scope], ctx);
      const kept = hits.flatMap((hit): RankedRecallHit[] => {
        if (hit.storeScore !== undefined) {
          // Under refine an output hit must hold every query word: its store score is the share of them.
          if (refine !== undefined && scope === 'outputs' && hit.storeScore < 1) return [];
          return [{ scope, ref: hit.ref, text: hit.text, score: hit.storeScore, label: hit.label, order: hit.order ?? NO_ORDER, tier: hit.tier, date: hit.date, approval: hit.approval, tags: hit.tags, fragment: hit.fragment }];
        }
        const matched = countWords(hit.countText ?? hit.text, queryWords);
        return matched >= minimum
          ? [{ scope, ref: hit.ref, text: hit.text, score: matched / queryWords.length, label: hit.label, tier: hit.tier, date: hit.date, approval: hit.approval, wikiCovered: hit.wikiCovered, tags: hit.tags, fragment: hit.fragment }]
          : [];
      });
      return { scope, kept, failed: false };
    } catch (error) {
      return { scope, kept: [], failed: true, refusal: error instanceof MemoryLocationRefused ? error.reason : undefined };
    }
  }));

  // The notes the wiki scope answers for are shown once, by the wiki groups, so they are left out when that scope answered.
  const wikiAnswered = outcomes.some((outcome) => outcome.scope === 'wiki' && !outcome.failed);
  const tagFilter = memoryOn ? tagFilterOf(args) : null;
  const ranked = outcomes
    .flatMap((outcome) => outcome.kept)
    .filter((hit) => tagFilter === null || passesTagFilter(hit, tagFilter))
    .filter((hit) => !(hit.wikiCovered && wikiAnswered))
    .sort((a, b) => rankOf(a) - rankOf(b) || (a.order ?? NO_ORDER) - (b.order ?? NO_ORDER) || b.score - a.score);
  const shown = new Set(refine ?? []);
  const seen = new Set<string>();
  const hits: RankedRecallHit[] = [];
  for (const hit of ranked) {
    if (shown.has(hit.ref)) continue;
    const key = normalizedKey(hit.text);
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(hit);
  }
  const refusals: Partial<Record<RecallScope, string>> = {};
  for (const outcome of outcomes) {
    if (outcome.refusal !== undefined) refusals[outcome.scope] = outcome.refusal;
  }
  return {
    hits,
    scopeErrors: outcomes.filter((outcome) => outcome.failed).map((outcome) => outcome.scope),
    refusals,
    notices,
    memoryRoot: ctx.memoryRoot,
  };
}

/** The type and tags a hit must carry under OMC_MEMORY=1: the type tag, when a type is asked for, and at least one of the tags. Lower-cased. */
interface TagFilter {
  type?: string;
  tags: string[];
}

/** The filter of a call, or null when it names no type and no tag; an empty tag list names none. */
function tagFilterOf(args: RecallArgs): TagFilter | null {
  const tags = (args.tags ?? []).map((tag) => tag.toLowerCase());
  if (args.type === undefined && tags.length === 0) return null;
  const filter: TagFilter = { tags };
  if (args.type !== undefined) filter.type = `type:${args.type}`;
  return filter;
}

/** Whether a hit passes the filter. A hit from a store that keeps no tags (notepad, output, session, shared memory) never does. */
function passesTagFilter(hit: RecallHit, filter: TagFilter): boolean {
  const own = (hit.tags ?? []).map((tag) => tag.toLowerCase());
  if (filter.type !== undefined && !own.includes(filter.type)) return false;
  return filter.tags.length === 0 || filter.tags.some((tag) => own.includes(tag));
}

/** The constant of reciprocal rank fusion: the hit at rank r (from 1) of a list scores 1 / (RRF_K + r) in that list. */
const RRF_K = 60;

/**
 * The identity of a hit across phrasings: its scope and ref, and for a session fragment its fragment identity, since one session yields several
 * fragments. The session text is not used: it is an excerpt cut around the query, so it differs between phrasings. An output yields several
 * chunks under one sha, and its chunk text does not depend on the query, so the text tells its chunks apart.
 */
function fusionKeyOf(hit: RankedRecallHit): string {
  const entry = `${hit.scope}:${hit.ref}`;
  if (hit.fragment !== undefined) return `${entry}\0${hit.fragment}`;
  return hit.scope === 'outputs' ? `${entry}\0${normalizedKey(hit.text)}` : entry;
}

/**
 * Fuses the ranked lists of the phrasings by reciprocal rank fusion. An entry scores the sum over the lists that hold it, once per list at its
 * best rank there: it is listed once however many phrasings find it, and several hits of one entry in one list add no score. Ties keep the best
 * rank the entry holds, then the order of the lists. Its text is the text of its best-ranked hit, and a text already listed is left out.
 */
function fuseRanked(lists: RankedRecallHit[][]): RankedRecallHit[] {
  const fused = new Map<string, { hit: RankedRecallHit; best: number; score: number }>();
  for (const list of lists) {
    const counted = new Set<string>();
    list.forEach((hit, index) => {
      const key = fusionKeyOf(hit);
      if (counted.has(key)) return;
      counted.add(key);
      const rank = index + 1;
      const entry = fused.get(key);
      if (entry === undefined) {
        fused.set(key, { hit, best: rank, score: 1 / (RRF_K + rank) });
        return;
      }
      entry.score += 1 / (RRF_K + rank);
      if (rank < entry.best) {
        entry.best = rank;
        entry.hit = hit;
      }
    });
  }
  const seen = new Set<string>();
  return [...fused.values()]
    .sort((a, b) => b.score - a.score || a.best - b.best)
    .map((entry) => entry.hit)
    .filter((hit) => {
      const key = normalizedKey(hit.text);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** The hits with at most MAX_OTHER_PROJECT_RESULTS hits of other projects, the first of them in the order given; the other hits stay. */
function keepOtherProjectHits(hits: RankedRecallHit[]): RankedRecallHit[] {
  let others = 0;
  return hits.filter((hit) => {
    if (hit.tier !== OTHER_PROJECT_TIER) return true;
    others += 1;
    return others <= MAX_OTHER_PROJECT_RESULTS;
  });
}

/**
 * Searches for the query, and under OMC_MEMORY=1 for each other phrasing, then merges the answers. One search keeps its order; several are fused
 * by reciprocal rank fusion. The reply keeps `limit` hits. Throws when the query or a phrasing has no words.
 */
export async function recallSearch(args: RecallArgs, options: RecallOptions = {}): Promise<RecallResult> {
  const memoryOn = memorySwitch('memory', process.env);
  // The other phrasings act only under OMC_MEMORY=1; without them the search is the query alone, as before.
  const phrasings = memoryOn ? (args.phrasings ?? []) : [];
  if (phrasings.some((phrasing) => wordsOf(phrasing).length === 0)) throw new Error('a phrasing has no words to match');
  const mirrors: MirrorChecks = { presence: new Map(), hidden: new Set() };
  const runs = await Promise.all([args.query, ...phrasings].map((query) => searchPhrasing({ ...args, query }, options, mirrors)));
  const fused = runs.length === 1 ? runs[0].hits : fuseRanked(runs.map((run) => run.hits));
  const kept = keepOtherProjectHits(fused).slice(0, args.limit ?? DEFAULT_LIMIT);
  // The first search that refuses a store names the reason, as the first search of one query does.
  const refusals = runs.reduce<Partial<Record<RecallScope, string>>>((all, run) => ({ ...run.refusals, ...all }), {});
  return {
    hits: kept,
    scopeErrors: [...new Set(runs.flatMap((run) => run.scopeErrors))],
    refusals,
    neighbors: memoryOn ? neighborLines(runs[0].memoryRoot, kept) : [],
    notices: [...new Set([...runs.flatMap((run) => run.notices), ...hiddenNoticeOf(mirrors)])],
  };
}

/**
 * The reply text: one block per hit with its scope, ref, label, approval and day under OMC_MEMORY=1, and score, then the notices, then scope_errors when a scope failed,
 * then the neighbour lines of the wiki pages among the hits.
 */
export function formatRecall(query: string, result: RecallResult): string {
  const refusals = Object.entries(result.refusals).map(([scope, reason]) => `Memory location refused for ${scope}: ${reason}`);
  const scopeErrors = result.scopeErrors.length > 0 ? `scope_errors:${JSON.stringify(result.scopeErrors)}` : '';
  const notices = [...refusals, ...result.notices, scopeErrors].filter(Boolean).join('\n');
  if (result.hits.length === 0) {
    return [`recall_search: no hit for "${query}"`, notices].filter(Boolean).join('\n');
  }
  const lead = `recall_search: ${result.hits.length} hit(s) for "${query}"`;
  const neighbors = capBytes(result.neighbors.map((line) => `neighbor: ${line}`).join('\n'), NEIGHBOR_MAX_BYTES);
  if (memorySwitch('memory', process.env)) return formatWholeHits(lead, notices, neighbors, result.hits);
  const reserved = bytes(lead) + (notices ? bytes(notices) + 1 : 0) + (neighbors ? bytes(neighbors) + 1 : 0);
  const share = Math.floor((REPLY_MAX_BYTES - reserved) / result.hits.length);
  const blocks = result.hits.map((hit, index) => {
    const label = hit.label === undefined ? '' : ` label=${hit.label}`;
    const approval = hit.approval === undefined ? '' : ` ${hit.approval}`;
    const day = hit.date === undefined ? '' : ` date=${hit.date}`;
    const head = `[${index + 1}] scope=${hit.scope} ref=${hit.ref}${label}${approval}${day} score=${hit.score.toFixed(2)}`;
    return `${head}\n${capBytes(hit.text, Math.max(0, share - bytes(head) - 1))}`;
  });
  return capBytes([lead, notices, ...blocks, neighbors].filter(Boolean).join('\n'), REPLY_MAX_BYTES);
}

/**
 * The reply under OMC_MEMORY=1: each hit keeps its whole text while the reply fits MEMORY_REPLY_MAX_BYTES. The room left is shared out
 * shortest hit first, so a short hit keeps its text and the room it does not use goes to the longer hits, wherever they stand in the reply.
 * A hit that does not fit is cut at a whole character and names how to open the whole text. With OMC_PRIVATE_TAGS=1 the private blocks are
 * left out, as memory_entry show leaves them out.
 */
function formatWholeHits(lead: string, notices: string, neighbors: string, hits: RankedRecallHit[]): string {
  const fixed = [lead, notices, neighbors].filter(Boolean);
  // A line break separates each part from the next.
  let remaining = MEMORY_REPLY_MAX_BYTES - fixed.reduce((sum, part) => sum + bytes(part), 0) - (fixed.length + hits.length - 1);
  const entries = hits.map((hit, index) => {
    const label = hit.label === undefined ? '' : ` label=${hit.label}`;
    const approval = hit.approval === undefined ? '' : ` ${hit.approval}`;
    const day = hit.date === undefined ? '' : ` date=${hit.date}`;
    const head = `[${index + 1}] scope=${hit.scope} ref=${hit.ref}${label}${approval}${day} score=${hit.score.toFixed(2)}`;
    const text = process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(hit.text) : hit.text;
    return { index, head, text, ref: hit.ref, size: bytes(`${head}\n${text}`) };
  });
  const blocks = new Array<string>(entries.length);
  // Shortest first, so the room a short hit does not use reaches the longer hits wherever they stand.
  [...entries].sort((a, b) => a.size - b.size).forEach((entry, done) => {
    const share = Math.max(0, Math.floor(remaining / (entries.length - done)));
    const block = entry.size <= share ? `${entry.head}\n${entry.text}` : cutBlock(entry.head, entry.text, entry.ref, share);
    blocks[entry.index] = block;
    remaining -= bytes(block);
  });
  return capBytes([lead, notices, ...blocks, neighbors].filter(Boolean).join('\n'), MEMORY_REPLY_MAX_BYTES);
}

/**
 * A hit cut to `room` bytes: its head, as much of its text as fits at a whole character, then the notice that names how to open it when
 * its ref opens an entry.
 */
function cutBlock(head: string, text: string, ref: string, room: number): string {
  // memory_entry show opens only the refs of entry-ref.ts; a notepad, output, session or project-memory fact hit has none.
  const notice = parseEntryRef(ref) === null ? '[truncated]' : `[truncated; full text: memory_entry show id=${ref}]`;
  const textRoom = room - bytes(head) - bytes(notice) - 2;
  return textRoom > 0 ? `${head}\n${capBytes(text, textRoom)}\n${notice}` : `${head}\n${notice}`;
}

/** The tool's reply for already-validated arguments: a hit list, or an error reply when the query has no words. */
export async function recallSearchReply(args: RecallArgs, options?: RecallOptions): Promise<Reply> {
  try {
    const result = await recallSearch(args, options);
    return { content: [{ type: 'text' as const, text: formatRecall(args.query, result) }] };
  } catch (error) {
    return { content: [{ type: 'text' as const, text: `recall_search: ${errorText(error)}` }], isError: true };
  }
}

const recallSearchSchema = {
  query: z.string().min(1).max(500).describe('Words to find; a hit needs at least half of them'),
  scopes: z.array(z.enum(RECALL_SCOPES)).min(1).max(RECALL_SCOPES.length).optional()
    .describe('Stores to search: notepad, project-memory, wiki, shared-memory, outputs, sessions (default: all)'),
  limit: z.number().int().min(1).max(LIMIT_MAX).optional().describe('Hits to return, 1 to 10 (default 5)'),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

/** The arguments of the memory groups, added to the schema only under OMC_MEMORY=1. */
const recallMemorySchema = {
  about: z.string().min(1).max(200).optional()
    .describe('Wiki pages about this exact file, issue number or component; other stores are left out'),
  as_of: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
    .describe('Answer for this day, YYYY-MM-DD: the decisions that held on it, not the newer ones'),
  refine: z.array(z.string().min(1).max(1000)).max(50).optional()
    .describe('Refs of the hits already shown: they are left out, and every query word is required'),
  projects: z.boolean().optional()
    .describe('Also search other consented projects, at most two hits (default true)'),
  phrasings: z.array(z.string().min(1).max(500)).max(4, 'at most 4 other phrasings: a fifth one is refused').optional()
    .describe('Up to four other phrasings of the question, in any language; the hits of every phrasing are fused by reciprocal rank fusion, each entry once'),
  type: z.enum(MEMORY_TYPES).optional()
    .describe('Only entries of this type: user, feedback, project or reference'),
  tags: z.array(z.string().min(1).max(100)).optional()
    .describe('Only entries that carry at least one of these tags, compared case-insensitively; an empty list names none'),
};

const recallSearchBaseObject = z.object(recallSearchSchema);
const recallSearchMemoryObject = z.object({ ...recallSearchSchema, ...recallMemorySchema });

/** The schema of the tool: with OMC_MEMORY=1 the memory arguments are added, otherwise it is the schema without them. */
function recallSchema() {
  return memorySwitch('memory', process.env) ? { ...recallSearchSchema, ...recallMemorySchema } : recallSearchSchema;
}

/** The arguments of a parsed call, in the shape recallSearch takes. */
function recallArgsOf(data: {
  query: string;
  scopes?: RecallScope[];
  limit?: number;
  workingDirectory?: string;
  about?: string;
  as_of?: string;
  refine?: string[];
  projects?: boolean;
  phrasings?: string[];
  type?: MemoryType;
  tags?: string[];
}): RecallArgs {
  return {
    query: data.query,
    scopes: data.scopes,
    limit: data.limit,
    workingDirectory: data.workingDirectory,
    about: data.about,
    asOf: data.as_of,
    refine: data.refine,
    projects: data.projects,
    phrasings: data.phrasings,
    type: data.type,
    tags: data.tags,
  };
}

const recallSearchTool = {
  name: 'recall_search',
  description: 'Search the notepad, project memory, wiki, shared memory, the output index and session history with one query. Returns the hits of each scope with a label; a scope that fails, or whose async read runs past 3 s, is named in scope_errors; a synchronous read (notepad, project memory, shared memory) is not cut off.',
  get schema() {
    return recallSchema();
  },
  handler: async (args: unknown): Promise<Reply> => {
    const memoryOn = memorySwitch('memory', process.env);
    const parsed = memoryOn ? recallSearchMemoryObject.safeParse(args ?? {}) : recallSearchBaseObject.safeParse(args ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ');
      return { content: [{ type: 'text' as const, text: `recall_search: ${detail}` }], isError: true };
    }
    return recallSearchReply(recallArgsOf(parsed.data));
  },
};

/** The recall tools, registered only with OMC_RECALL_SEARCH=1. */
export const recallTools = [recallSearchTool];
