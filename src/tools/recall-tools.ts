/**
 * recall_search: one query over the context stores. Each scope is read in parallel (notepad, project memory, wiki, shared
 * memory, the output index and session history), gets 3 s to answer, and keeps the keyword hits that contain at least half of the
 * query words, counted over the whole text; the output index and session history keep what their own search matched.
 * Hits are de-duplicated by their normalized text; project scopes come before session history, and output hits below 0.5 after it. A scope that fails
 * or runs late is named in scope_errors and the other scopes still answer.
 * Registered only when OMC_RECALL_SEARCH=1 is set when the server starts: in the standalone registry (tool-registry.ts), in the
 * in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts).
 * With OMC_MEMORY_INDEX=1 the notepad, project-memory and wiki scopes are answered by the memory index, whose hits are not counted again.
 */

import { z } from 'zod';
import { readNotepad } from '../hooks/notepad/index.js';
import { loadProjectMemory } from '../hooks/project-memory/index.js';
import { resolveProjectMemoryRoot } from '../hooks/project-memory/root.js';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { queryWiki } from '../hooks/wiki/query.js';
import {
  foldText,
  memoryIndexEnabled,
  nativeMemoryDocs,
  searchMemoryWiki,
  tokensOf,
  type MemoryKind,
} from '../hooks/wiki/memory-index.js';
import { isSharedMemoryEnabled, listEntries, listNamespaces, readEntry } from '../lib/shared-memory.js';
import { getOmcRoot, validateWorkingDirectory, validateWorkingDirectoryOrLinkedWorktree } from '../lib/worktree-paths.js';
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
/** Project scopes come first; session history comes last (see rankOf for the output hits below half of the query words). */
const SCOPE_RANK: Record<RecallScope, number> = {
  notepad: 0,
  'project-memory': 0,
  wiki: 0,
  'shared-memory': 1,
  outputs: 1,
  sessions: 2,
};
/** Top-level project memory fields that hold no recallable facts. */
const PROJECT_MEMORY_METADATA = new Set(['version', 'lastScanned', 'projectRoot']);
/** A session transcript holds a recall_search call as a tool_use block (its name, then its input), and its reply as a tool_result that starts with `recall_search:`. Tested on the start of the entry's text. */
const RECALL_CALL = /^(?:\S*__)?recall_search[: ]/;

export interface RecallHit {
  scope: RecallScope;
  /** Where the hit is: a page id, a notepad line, a session id, a memory key or an output sha. */
  ref: string;
  text: string;
  /** The whole text the query words are counted in, when `text` is only an excerpt of it. Defaults to `text`. */
  countText?: string;
  /** Set by a reader whose store decided the match (memory index, output index, session history): the hit is kept, with this score. */
  storeScore?: number;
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
}

export type RecallReader = (ctx: RecallContext) => Promise<RecallHit[]>;

export interface RecallArgs {
  query: string;
  scopes?: RecallScope[];
  limit?: number;
  workingDirectory?: string;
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

/** The memory index answers for the given kinds in `root`; null when it cannot be used, so the keyword reader runs instead. */
async function memoryIndexHits(ctx: RecallContext, kinds: MemoryKind[], scope: RecallScope, root: string): Promise<RecallHit[] | null> {
  const search = await searchMemoryWiki(root, ctx.query, {
    kinds,
    limit: ctx.limit,
    mode: 'any',
    egress: memoryEgress(ctx.workingDirectory || process.cwd(), root),
  });
  if (!search) return null;
  // The index admitted each hit by a query word or fragment and ordered it, so the reply keeps the hit as it is.
  return search.matches.map((match) => ({
    scope,
    ref: match.doc.id,
    text: `${match.doc.title}. ${match.preview.text}`,
    storeScore: match.score,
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
  if (memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['note', 'directive', 'native'], 'project-memory', ctx.memoryRoot);
    if (hits) return hits;
  }
  // Without OMC_MEMORY=1 the stored memory is read from the project memory root of the project root, as before.
  const memory = await loadProjectMemory(memorySwitch('memory', process.env) ? ctx.memoryRoot : resolveProjectMemoryRoot(ctx.root));
  const stored = memory ? leafStrings(memory).map((leaf) => ({ scope: 'project-memory' as const, ref: leaf.ref, text: leaf.text })) : [];
  // The Claude Code notes are read here too, for when the index does not answer; they are none without OMC_MEMORY=1.
  const notes = nativeMemoryDocs(ctx.memoryRoot).map((doc) => ({
    scope: 'project-memory' as const,
    ref: doc.id,
    text: `${doc.title}. ${doc.content}`,
    countText: `${doc.title}\n${doc.content}`,
  }));
  return [...stored, ...notes];
}

async function wikiReader(ctx: RecallContext): Promise<RecallHit[]> {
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

/** The order of a hit: its scope's rank, except an output hit below half of the query words, which comes after session history. */
function rankOf(hit: RankedRecallHit): number {
  return hit.scope === 'outputs' && hit.score < 0.5 ? SCOPE_RANK.sessions + 1 : SCOPE_RANK[hit.scope];
}

/**
 * Searches the chosen scopes in parallel and merges the answers: a keyword hit needs at least half of the query words, project
 * scopes come first, and a text found twice keeps its first (highest-ranked) hit.
 * Throws when the query has no words.
 */
export async function recallSearch(args: RecallArgs, options: RecallOptions = {}): Promise<RecallResult> {
  const queryWords = wordsOf(args.query);
  if (queryWords.length === 0) throw new Error('the query has no words to match');
  const root = validateWorkingDirectory(args.workingDirectory);
  const limit = args.limit ?? DEFAULT_LIMIT;
  const scopes = [...new Set(args.scopes ?? RECALL_SCOPES)];
  const readers = { ...DEFAULT_READERS, ...options.readers };
  const memory = memoryRootOf(root, args.workingDirectory);
  const ctx: RecallContext = {
    root,
    memoryRoot: memory.ok ? memory.root : root,
    workingDirectory: args.workingDirectory,
    query: args.query,
    limit: Math.min(limit * STORE_FETCH_FACTOR, STORE_FETCH_MAX),
  };
  const minimum = Math.ceil(queryWords.length / 2);

  const outcomes = await Promise.all(scopes.map(async (scope): Promise<ScopeOutcome> => {
    if (!memory.ok && MEMORY_SCOPES.has(scope)) return { scope, kept: [], failed: true, refusal: memory.reason };
    try {
      const hits = await runScope(readers[scope], ctx);
      const kept = hits.flatMap((hit): RankedRecallHit[] => {
        if (hit.storeScore !== undefined) return [{ scope, ref: hit.ref, text: hit.text, score: hit.storeScore }];
        const matched = countWords(hit.countText ?? hit.text, queryWords);
        return matched >= minimum ? [{ scope, ref: hit.ref, text: hit.text, score: matched / queryWords.length }] : [];
      });
      return { scope, kept, failed: false };
    } catch (error) {
      return { scope, kept: [], failed: true, refusal: error instanceof MemoryLocationRefused ? error.reason : undefined };
    }
  }));

  const ranked = outcomes
    .flatMap((outcome) => outcome.kept)
    .sort((a, b) => rankOf(a) - rankOf(b) || b.score - a.score);
  const seen = new Set<string>();
  const hits: RankedRecallHit[] = [];
  for (const hit of ranked) {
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
    hits: hits.slice(0, limit),
    scopeErrors: outcomes.filter((outcome) => outcome.failed).map((outcome) => outcome.scope),
    refusals,
  };
}

/** The reply text: one block per hit with its scope, ref and score, then scope_errors when a scope failed. */
export function formatRecall(query: string, result: RecallResult): string {
  const refusals = Object.entries(result.refusals).map(([scope, reason]) => `Memory location refused for ${scope}: ${reason}`);
  const scopeErrors = result.scopeErrors.length > 0 ? `scope_errors:${JSON.stringify(result.scopeErrors)}` : '';
  const notices = [...refusals, scopeErrors].filter(Boolean).join('\n');
  if (result.hits.length === 0) {
    return [`recall_search: no hit for "${query}"`, notices].filter(Boolean).join('\n');
  }
  const lead = `recall_search: ${result.hits.length} hit(s) for "${query}"`;
  const reserved = bytes(lead) + (notices ? bytes(notices) + 1 : 0);
  const share = Math.floor((REPLY_MAX_BYTES - reserved) / result.hits.length);
  const blocks = result.hits.map((hit, index) => {
    const head = `[${index + 1}] scope=${hit.scope} ref=${hit.ref} score=${hit.score.toFixed(2)}`;
    return `${head}\n${capBytes(hit.text, Math.max(0, share - bytes(head) - 1))}`;
  });
  return capBytes([lead, notices, ...blocks].filter(Boolean).join('\n'), REPLY_MAX_BYTES);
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

const recallSearchTool = {
  name: 'recall_search',
  description: 'Search the notepad, project memory, wiki, shared memory, the output index and session history with one query. Returns the hits of each scope with a label; a scope that fails, or whose async read runs past 3 s, is named in scope_errors; a synchronous read (notepad, project memory, shared memory) is not cut off.',
  schema: recallSearchSchema,
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(recallSearchSchema).safeParse(args ?? {});
    if (!parsed.success) {
      const detail = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ');
      return { content: [{ type: 'text' as const, text: `recall_search: ${detail}` }], isError: true };
    }
    return recallSearchReply(parsed.data);
  },
};

/** The recall tools, registered only with OMC_RECALL_SEARCH=1. */
export const recallTools = [recallSearchTool];
