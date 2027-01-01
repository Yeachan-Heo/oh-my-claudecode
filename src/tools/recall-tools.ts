/**
 * recall_search: one query over the context stores. Each scope is read in parallel (notepad, project memory, wiki, shared
 * memory, the output index and session history), gets 3 s to answer, and keeps the keyword hits that contain at least half of the
 * query words, counted over the whole text; the output index and session history keep what their own search matched.
 * Hits are de-duplicated by their normalized text; project scopes come before session history, and output hits below 0.5 after it. A scope that fails
 * or runs late is named in scope_errors and the other scopes still answer.
 * Registered only when OMC_RECALL_SEARCH=1 is set when the server starts: in the standalone registry (tool-registry.ts), in the
 * in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts).
 * With OMC_MEMORY_INDEX=1 the notepad, project-memory and wiki scopes are answered by the memory index, whose hits are not counted again.
 * With OMC_MEMORY=1 the wiki scope is the memory groups, merged by mergeMemoryResults in this order: this project's wiki (and the
 * wiki of its linked worktree, labelled with its branch), its team folder, the global library, then other consented projects (at
 * most two). Claude Code notes come right after this project's wiki. A superseded or withdrawn page is read only to hide its copies.
 * The arguments about, as_of, refine and projects exist only with OMC_MEMORY=1.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { readNotepad } from '../hooks/notepad/index.js';
import { loadProjectMemory } from '../hooks/project-memory/index.js';
import { resolveProjectMemoryRoot } from '../hooks/project-memory/root.js';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { queryWiki } from '../hooks/wiki/query.js';
import { sha256Hex } from '../hooks/wiki/history.js';
import { edgeLine, neighborsOf } from '../hooks/wiki/graph.js';
import { type MemoryRankCandidate, rankMemory } from '../hooks/wiki/memory-rank.js';
import { getWikiDir, isActivePage, readAllPages, readPageFile, serializePage, type GlobalWiki } from '../hooks/wiki/storage.js';
import type { WikiPage } from '../hooks/wiki/types.js';
import { globalWikiOf } from '../features/memory/global.js';
import { entriesAt } from '../features/memory/past.js';
import { otherHitKey, searchConsentedProjects } from '../features/memory/project-search.js';
import { type MemoryCandidate, type MemoryGroup, type MemoryState, mergeMemoryResults } from '../features/memory/merge-results.js';
import { readOtherTeamEntries, type TeamEntry } from '../features/memory/team.js';
import { TeamKeysError } from '../features/memory/team-link.js';
import {
  foldText,
  memoryIndexEnabled,
  type MemoryKind,
  type MemoryMatchMode,
  type MemoryScope,
  type MemoryWikiMatch,
  nativeMemoryDocs,
  searchMemoryWiki,
  tokensOf,
} from '../hooks/wiki/memory-index.js';
import { isSharedMemoryEnabled, listEntries, listNamespaces, readEntry } from '../lib/shared-memory.js';
import {
  getOmcRoot,
  resolveWorkingDirectoryOrLinkedWorktree,
  sameCanonicalPath,
  validateWorkingDirectory,
  validateWorkingDirectoryOrLinkedWorktree,
} from '../lib/worktree-paths.js';
import { searchSessionHistory } from '../features/session-history-search/index.js';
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
/** The longest block of neighbour lines, in bytes, and how many edges it may name. Neighbours never take a hit's place. */
const NEIGHBOR_MAX_BYTES = 600;
const NEIGHBOR_MAX_LINES = 5;
/** The order of scopes in the reply, lower first. Memory hits carry their own order (see MEMORY_TIER). */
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
/** The order of the memory groups under OMC_MEMORY=1, lower first: this project, its Claude notes, team, library, other projects. */
const MEMORY_TIER: Record<MemoryGroup['scope'], number> = { project: 0, team: 2, global: 3, 'other-project': 4, session: 5 };
const NOTES_TIER = 1;
/** Top-level project memory fields that hold no recallable facts. */
const PROJECT_MEMORY_METADATA = new Set(['version', 'lastScanned', 'projectRoot']);
/** A session transcript holds a recall_search call as a tool_use block (its name, then its input), and its reply as a tool_result that starts with `recall_search:`. Tested on the start of the entry's text. */
const RECALL_CALL = /^(?:\S*__)?recall_search[: ]/;
const EPOCH_DAY = '1970-01-01';
const NO_ORDER = Number.MAX_SAFE_INTEGER;
/** The longest a git call may run, in milliseconds. */
const GIT_TIMEOUT_MS = 5000;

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
  /** Order class of a memory hit under OMC_MEMORY=1, lower first (see MEMORY_TIER); hits without one keep their scope order. */
  tier?: number;
}

export interface RankedRecallHit extends RecallHit {
  /** Share of the query words the hit contains, at least 0.5 for a keyword hit; for a store-matched hit, the store's score. */
  score: number;
}

export interface RecallContext {
  /** The project root, validated. */
  root: string;
  /** The root the notepad, project-memory and wiki readers and their index address, resolved once per call: the memory location under OMC_MEMORY=1, else `root`. */
  memoryRoot: string;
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
}

export type RecallReader = (ctx: RecallContext) => Promise<RecallHit[]>;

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
    egress: memoryEgress(ctx.workingDirectory || process.cwd(), root),
  });
  if (!search) return null;
  // The index admitted each hit by a query word or fragment and ordered it, so the reply keeps the hit as it is.
  return search.matches.map((match) => ({
    scope,
    ref: match.doc.id,
    text: `${match.doc.title}. ${match.preview.text}`,
    storeScore: match.score,
    label: match.doc.kind === 'native' ? 'claude-notes' : undefined,
  }));
}

async function notepadReader(ctx: RecallContext): Promise<RecallHit[]> {
  if (memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['notepad'], 'notepad', ctx.memoryRoot);
    if (hits) return hits;
  }
  const lines = (readNotepad(ctx.memoryRoot) ?? '').split('\n').map((line) => line.trim());
  return lines
    .map((text, index) => ({ scope: 'notepad' as const, ref: `notepad:line ${index + 1}`, text }))
    .filter((hit) => hit.text !== '' && !hit.text.startsWith('#'));
}

/**
 * The memory root of a call, resolved once: under OMC_MEMORY=1 the memory location of the directory, as the wiki tools resolve it (the
 * root project_memory_* writes to, so a note written in a linked worktree is read back), or the reason it is refused, a foreign
 * repository included; otherwise the project root.
 */
function memoryRootOf(root: string, workingDirectory: string | undefined): { ok: true; root: string } | { ok: false; reason: string } {
  if (!memorySwitch('memory', process.env)) return { ok: true, root };
  const resolved = resolveWikiRoot(workingDirectory);
  if (resolved.ok) return { ok: true, root: resolved.root };
  return { ok: false, reason: resolved.error instanceof MemoryLocationRefused ? resolved.error.reason : resolved.error.message };
}

/** The scopes that read the memory location: when it is refused, each of them reads nothing and names the reason. */
const MEMORY_SCOPES: ReadonlySet<RecallScope> = new Set(['notepad', 'project-memory', 'wiki']);

async function projectMemoryReader(ctx: RecallContext): Promise<RecallHit[]> {
  const tier = memorySwitch('memory', process.env) ? NOTES_TIER : undefined;
  if (memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['note', 'directive', 'native'], 'project-memory', ctx.memoryRoot);
    if (hits) return hits.map((hit) => ({ ...hit, tier }));
  }
  // Without OMC_MEMORY=1 the stored memory is read from the project memory root of the project root, as before.
  const memory = await loadProjectMemory(memorySwitch('memory', process.env) ? ctx.memoryRoot : resolveProjectMemoryRoot(ctx.root));
  const stored = memory ? leafStrings(memory).map((leaf) => ({ scope: 'project-memory' as const, ref: leaf.ref, text: leaf.text, tier })) : [];
  // The Claude Code notes are read here too, for when the index does not answer; they are none without OMC_MEMORY=1.
  const notes = nativeMemoryDocs(ctx.memoryRoot).map((doc) => ({
    scope: 'project-memory' as const,
    ref: doc.id,
    text: `${doc.title}. ${doc.content}`,
    countText: `${doc.title}\n${doc.content}`,
    label: 'claude-notes',
    tier,
  }));
  return [...stored, ...notes];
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
  /** The files, issues and components the page is about. */
  about: readonly string[];
  /** The score of the hit. */
  score: number;
}

const slugOf = (id: string): string => id.replace(/\.md$/, '');
const dayOf = (text: string | undefined): string => /^\d{4}-\d{2}-\d{2}/.exec(text ?? '')?.[0] ?? '';

/** The key that names one candidate: its group, project, file name and branch. */
function keyOf(scope: string, project: string, id: string, branch: string | null): string {
  return [scope, project, id, branch ?? ''].join('\0');
}

function stateOf(page: WikiPage): MemoryState {
  return page.frontmatter.lifecycle ?? 'active';
}

/**
 * A wiki page as a memory item. `dated` ranks the page by the days it holds (as_of), so a page that starts after the day is left out;
 * otherwise the page is in force now, unless its end day has passed.
 */
function pageItem(
  page: WikiPage,
  path: string,
  where: { scope: 'project' | 'global'; project: string; branch: string | null; state: MemoryState; dated: boolean },
  text?: string,
): MemoryItem {
  const fm = page.frontmatter;
  const day = dayOf(fm.valid_from ?? fm.created);
  const isGlobal = where.scope === 'global';
  const validUntil = dayOf(fm.valid_until);
  const validFrom = dayOf(fm.valid_from);
  return {
    scope: isGlobal ? 'global' : 'project',
    candidate: {
      id: page.filename,
      project: where.project,
      source: 'wiki',
      branch: where.branch,
      title: fm.title,
      date: day,
      origin: fm.origin ?? (fm.tags.includes('auto-captured') ? 'agent' : 'owner'),
      state: where.state,
      sha256: existsSync(path) ? sha256Hex(readFileSync(path)) : sha256Hex(serializePage(page)),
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
    },
    ref: `${isGlobal ? 'global' : 'wiki'}:${slugOf(page.filename)}`,
    text: text ?? `${fm.title}. ${page.content}`,
    about: fm.about ?? [],
    score: 0,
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
    ref: `team:${slugOf(entry.id)}`,
    text: `${entry.title}. ${entry.content}`,
    about: entry.about,
    score: 0,
  };
}

/** The items the word ranking of memory-rank.ts returns, in its order, each with its score. */
function rankedItems(query: string, project: string, items: MemoryItem[], today: string, asOf: string | undefined): MemoryItem[] {
  const byRank = new Map<MemoryRankCandidate, MemoryItem>();
  for (const item of items) if (item.rank) byRank.set(item.rank, item);
  const hits = rankMemory(
    { text: query, project, today, ...(asOf === undefined ? {} : { asOf }) },
    [...byRank.keys()],
  );
  return hits.flatMap((hit): MemoryItem[] => {
    const item = byRank.get(hit.candidate);
    return item === undefined ? [] : [{ ...item, score: hit.score }];
  });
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

/** The items the memory index returns for the scopes, each read again from its page; null when the index cannot answer. */
async function indexedItems(
  ctx: RecallContext,
  scope: 'project' | 'global',
  scopes: MemoryScope[],
  project: string,
): Promise<MemoryItem[] | null> {
  const search = await searchMemoryWiki(ctx.memoryRoot, ctx.query, {
    kinds: ['wiki'],
    scopes,
    mode: ctx.mode,
    limit: ctx.limit,
    egress: memoryEgress(ctx.workingDirectory || process.cwd(), ctx.memoryRoot),
  });
  if (!search) return null;
  return search.matches.flatMap((match: MemoryWikiMatch): MemoryItem[] => {
    // The index holds active pages only. The page is read again for its fields; the hit keeps the index's excerpt and score.
    const page = readPageFile(match.doc.path, basename(match.doc.path));
    if (page === null || !isActivePage(page)) return [];
    const item = pageItem(page, match.doc.path, { scope, project, branch: null, state: 'active', dated: false }, `${page.frontmatter.title}. ${match.preview.text}`);
    return [{ ...item, score: match.score }];
  });
}

/** The name of the branch a linked worktree checks out; its folder name when HEAD is detached. */
function branchNameOf(root: string): string {
  try {
    const name = execFileSync('git', ['-C', root, 'symbolic-ref', '--short', '-q', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    }).trim();
    return name === '' ? basename(root) : name;
  } catch {
    // A detached HEAD has no branch name, so the folder of the checkout names it.
    return basename(root);
  }
}

/** Whether a checkout is a linked worktree: its git directory is not the common one of its repository. A repository of its own is not. */
function isLinkedWorktree(root: string): boolean {
  try {
    // Without --path-format, which git before 2.31 does not know. Git prints each path relative to `root` or absolute, so both are resolved against it.
    const [gitDir = '', commonDir = ''] = execFileSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    }).trim().split(/\r?\n/);
    return gitDir !== '' && commonDir !== '' && !sameCanonicalPath(resolve(root, gitDir), resolve(root, commonDir));
  } catch {
    return false;
  }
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
 * The memory groups of a wiki query under OMC_MEMORY=1, merged by mergeMemoryResults: this project's pages, the branch wiki, the team
 * folder, the global library and, when asked, other consented projects. Pages that are superseded or withdrawn, or that did not hold
 * on the day asked about, are not results; they are passed in only to hide their copies in the other groups. A team copy of one of
 * this project's own pages is not a result either, in any state: the page is the source of truth. Without SQLite the active pages
 * are ranked from their files.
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

  // This project: the pages in force now, or the pages that held on the day asked about.
  const own: MemoryItem[] = [];
  const hidden: MemoryItem[] = [];
  const pages = readAllPages(project);
  if (asOf === undefined) {
    const dir = getWikiDir(project);
    for (const page of pages) {
      if (!isActivePage(page)) {
        hidden.push(pageItem(page, join(dir, page.filename), { scope: 'project', project, branch: null, state: stateOf(page), dated: false }));
      }
    }
    const indexed = indexOn ? await indexedItems(ctx, 'project', ['project'], project) : null;
    if (indexed !== null) {
      own.push(...aboutFilter(indexed, ctx.about));
    } else {
      const active = pages.filter(isActivePage).map((page) => pageItem(page, join(dir, page.filename), { scope: 'project', project, branch: null, state: 'active', dated: false }));
      own.push(...rankedItems(ctx.query, project, wordsFilter(aboutFilter(active, ctx.about), ctx.mode, words), today, undefined));
    }
  } else {
    const past = entriesAt(project, asOf);
    if (!past.recorded) ctx.notices.push(`as_of: no decision was recorded on or before ${asOf}`);
    if (past.unreadable.length > 0) ctx.notices.push(`as_of: ${past.unreadable.length} page(s) could not be read`);
    const dir = getWikiDir(project);
    const heldFilenames = new Set(past.entries.map((page) => page.filename));
    // A page that did not hold on the day is not shown; it hides its copies in the other groups as a superseded page does now.
    for (const page of pages) {
      if (heldFilenames.has(page.filename)) continue;
      const state = stateOf(page);
      hidden.push(pageItem(page, join(dir, page.filename), { scope: 'project', project, branch: null, state: state === 'active' ? 'superseded' : state, dated: true }));
    }
    const held = past.entries.map((page) => pageItem(page, join(dir, page.filename), { scope: 'project', project, branch: null, state: 'active', dated: true }));
    own.push(...rankedItems(ctx.query, project, wordsFilter(aboutFilter(held, ctx.about), ctx.mode, words), today, asOf));
  }

  // The wiki of a linked worktree, labelled with its branch, for the days in force now.
  const branch = dated ? null : branchWikiOf(ctx.workingDirectory, project);
  const branchAll: MemoryItem[] = [];
  if (branch !== null) {
    for (const page of readAllPages(branch.wiki)) {
      branchAll.push(pageItem(page, join(branch.wiki.wikiDir, page.filename), { scope: 'project', project, branch: branch.name, state: stateOf(page), dated: false }));
    }
  }
  const branchHidden = branchAll.filter((item) => item.candidate.state !== 'active');
  const branchActive = rankedItems(
    ctx.query,
    project,
    wordsFilter(aboutFilter(branchAll.filter((item) => item.candidate.state === 'active'), ctx.about), ctx.mode, words),
    today,
    undefined,
  );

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
  const teamActive = rankedItems(
    ctx.query,
    project,
    wordsFilter(aboutFilter(teamAll.filter((item) => item.candidate.state === 'active'), ctx.about), ctx.mode, words),
    today,
    asOf,
  );

  // The global library, read-only, in force now or on the day asked about.
  let globalItems: MemoryItem[];
  const globalIndexed = indexOn ? await indexedItems(ctx, 'global', ['global'], library.wikiDir) : null;
  if (globalIndexed !== null) {
    globalItems = aboutFilter(globalIndexed, ctx.about);
  } else {
    const dir = getWikiDir(library);
    const active = readAllPages(library).filter(isActivePage).map((page) => pageItem(page, join(dir, page.filename), { scope: 'global', project: library.wikiDir, branch: null, state: 'active', dated }));
    globalItems = rankedItems(ctx.query, project, wordsFilter(aboutFilter(active, ctx.about), ctx.mode, words), today, asOf);
  }

  // Other consented projects: they are left out for a day and for a question about one file.
  const other: MemoryItem[] = [];
  if (ctx.projects && !dated && ctx.about === undefined) {
    const search = await searchConsentedProjects(ctx.query, { currentDirectory: ctx.workingDirectory || ctx.root, now, mode: ctx.mode });
    if (!search.otherProjectsSearched) ctx.notices.push('other projects: not searched');
    for (const candidate of search.group.entries) {
      const hit = search.hits.get(otherHitKey(candidate.project, candidate.id));
      if (hit === undefined) continue;
      other.push({ scope: 'other-project', candidate, ref: `wiki:${slugOf(candidate.id)}`, text: hit.text, about: [], score: hit.score });
    }
  }

  const items = [...own, ...branchActive, ...hidden, ...branchHidden, ...teamActive, ...globalItems, ...other];
  const groups: MemoryGroup[] = [
    { scope: 'project', entries: [...own, ...branchActive, ...hidden, ...branchHidden].map((item) => item.candidate) },
    { scope: 'team', entries: teamActive.map((item) => item.candidate) },
    { scope: 'global', entries: globalItems.map((item) => item.candidate) },
    { scope: 'other-project', entries: other.map((item) => item.candidate) },
  ];
  const byKey = new Map(items.map((item): [string, MemoryItem] => [
    keyOf(item.scope, item.candidate.project, item.candidate.id, item.candidate.branch),
    item,
  ]));
  const results = mergeMemoryResults(groups, items.length);
  return results.flatMap((result, order): RecallHit[] => {
    const item = byKey.get(keyOf(result.scope, result.project, result.id, result.branch));
    if (item === undefined) return [];
    return [{
      scope: 'wiki',
      ref: item.ref,
      text: item.text,
      storeScore: item.score,
      label: result.label,
      order,
      tier: MEMORY_TIER[result.scope],
    }];
  });
}

async function wikiReader(ctx: RecallContext): Promise<RecallHit[]> {
  // Under OMC_MEMORY=1 the wiki is read as the memory groups: this project, its branch, the team, the library and other projects.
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
  // out the off-record sessions and masks the text of the others before a match is taken from it.
  const report = await searchSessionHistory(
    { query: ctx.query, limit: ctx.limit, workingDirectory: ctx.root, skipOffRecord: true, maskText: maskSessionText },
    (text) => RECALL_CALL.test(text),
  );
  // The history keeps only the entries that hold every query word or the phrase, so each hit has all of them.
  return report.results
    .map((result) => ({ scope: 'sessions' as const, ref: `session:${result.sessionId}`, text: result.excerpt, storeScore: 1 }));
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

/** The order of a hit: its memory tier, else its scope's rank, except an output hit below half of the query words, which comes last. */
function rankOf(hit: RankedRecallHit): number {
  if (hit.tier !== undefined) return hit.tier;
  return hit.scope === 'outputs' && hit.score < 0.5 ? OUTPUT_LOW_RANK : SCOPE_RANK[hit.scope];
}

/** Edge lines of the wiki pages of this project among the hits, as neighborsOf names them. */
function neighborLines(memoryRoot: string, hits: RankedRecallHit[]): string[] {
  const lines = new Set<string>();
  for (const hit of hits) {
    if (hit.scope !== 'wiki' || hit.label !== 'project' || !hit.ref.startsWith('wiki:')) continue;
    for (const edge of neighborsOf(memoryRoot, `${hit.ref.slice('wiki:'.length)}.md`)) lines.add(edgeLine(edge));
  }
  return [...lines].slice(0, NEIGHBOR_MAX_LINES);
}

/**
 * Searches the chosen scopes in parallel and merges the answers: a keyword hit needs at least half of the query words (all of them
 * with refine), project scopes come first, and a text found twice keeps its first (highest-ranked) hit.
 * Throws when the query has no words.
 */
export async function recallSearch(args: RecallArgs, options: RecallOptions = {}): Promise<RecallResult> {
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
  const memory = memoryRootOf(root, args.workingDirectory);
  const notices: string[] = [];
  const ctx: RecallContext = {
    root,
    memoryRoot: memory.ok ? memory.root : root,
    workingDirectory: args.workingDirectory,
    query: args.query,
    limit: Math.min(limit * STORE_FETCH_FACTOR, STORE_FETCH_MAX),
    mode: refine === undefined ? 'any' : 'all',
    about,
    asOf,
    projects,
    notices,
  };
  const minimum = refine === undefined ? Math.ceil(queryWords.length / 2) : queryWords.length;

  const outcomes = await Promise.all(scopes.map(async (scope): Promise<ScopeOutcome> => {
    if (!memory.ok && MEMORY_SCOPES.has(scope)) return { scope, kept: [], failed: true, refusal: memory.reason };
    try {
      const hits = await runScope(readers[scope], ctx);
      const kept = hits.flatMap((hit): RankedRecallHit[] => {
        if (hit.storeScore !== undefined) {
          // Under refine an output hit must hold every query word: its store score is the share of them.
          if (refine !== undefined && scope === 'outputs' && hit.storeScore < 1) return [];
          return [{ scope, ref: hit.ref, text: hit.text, score: hit.storeScore, label: hit.label, order: hit.order ?? NO_ORDER, tier: hit.tier }];
        }
        const matched = countWords(hit.countText ?? hit.text, queryWords);
        return matched >= minimum
          ? [{ scope, ref: hit.ref, text: hit.text, score: matched / queryWords.length, label: hit.label, tier: hit.tier }]
          : [];
      });
      return { scope, kept, failed: false };
    } catch (error) {
      return { scope, kept: [], failed: true, refusal: error instanceof MemoryLocationRefused ? error.reason : undefined };
    }
  }));

  const ranked = outcomes
    .flatMap((outcome) => outcome.kept)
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
  const kept = hits.slice(0, limit);
  const refusals: Partial<Record<RecallScope, string>> = {};
  for (const outcome of outcomes) {
    if (outcome.refusal !== undefined) refusals[outcome.scope] = outcome.refusal;
  }
  return {
    hits: kept,
    scopeErrors: outcomes.filter((outcome) => outcome.failed).map((outcome) => outcome.scope),
    refusals,
    neighbors: memoryOn ? neighborLines(ctx.memoryRoot, kept) : [],
    notices,
  };
}

/**
 * The reply text: one block per hit with its scope, ref, label and score, then the notices, then scope_errors when a scope failed,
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
  const reserved = bytes(lead) + (notices ? bytes(notices) + 1 : 0) + (neighbors ? bytes(neighbors) + 1 : 0);
  const share = Math.floor((REPLY_MAX_BYTES - reserved) / result.hits.length);
  const blocks = result.hits.map((hit, index) => {
    const label = hit.label === undefined ? '' : ` label=${hit.label}`;
    const head = `[${index + 1}] scope=${hit.scope} ref=${hit.ref}${label} score=${hit.score.toFixed(2)}`;
    return `${head}\n${capBytes(hit.text, Math.max(0, share - bytes(head) - 1))}`;
  });
  return capBytes([lead, notices, ...blocks, neighbors].filter(Boolean).join('\n'), REPLY_MAX_BYTES);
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
  refine: z.array(z.string().min(1).max(200)).max(50).optional()
    .describe('Refs of the hits already shown: they are left out, and every query word is required'),
  projects: z.boolean().optional()
    .describe('Also search other consented projects, at most two hits (default true)'),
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
