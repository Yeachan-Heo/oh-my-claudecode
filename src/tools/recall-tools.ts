/**
 * recall_search: one query over the context stores. Each scope is read in parallel (notepad, project memory, wiki, shared
 * memory, the output index and session history), gets 3 s to answer, and keeps only the hits that contain at least half of the
 * query words. Hits are de-duplicated by their normalized text; project scopes come before session history. A scope that fails
 * or runs late is named in scope_errors and the other scopes still answer.
 * Registered only when OMC_RECALL_SEARCH=1 is set when the server starts: in the standalone registry (tool-registry.ts), in the
 * in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts).
 * With OMC_MEMORY_INDEX=1 the notepad, project-memory and wiki scopes are answered by the memory index.
 */

import { z } from 'zod';
import { readNotepad } from '../hooks/notepad/index.js';
import { loadProjectMemory } from '../hooks/project-memory/index.js';
import { resolveProjectMemoryRoot } from '../hooks/project-memory/root.js';
import { queryWiki } from '../hooks/wiki/query.js';
import {
  foldText,
  memoryIndexEnabled,
  searchMemoryWiki,
  tokensOf,
  type MemoryKind,
} from '../hooks/wiki/memory-index.js';
import { isSharedMemoryEnabled, listEntries, listNamespaces, readEntry } from '../lib/shared-memory.js';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { searchSessionHistory } from '../features/session-history-search/index.js';
import {
  closeStore,
  ftsStoreUnavailableReason,
  openStore,
  search as searchOutputs,
} from '../../scripts/lib/fts-store.mjs';
import { OUTPUT_INDEX_NAME, OUTPUT_RETENTION_DAYS } from '../../scripts/lib/tool-output-compress.mjs';
import { resolveWikiRoot } from './wiki-tools.js';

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
/** Project scopes come first; session history comes last, whatever the score. */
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

export interface RecallHit {
  scope: RecallScope;
  /** Where the hit is: a page id, a notepad line, a session id, a memory key or an output sha. */
  ref: string;
  text: string;
}

export interface RankedRecallHit extends RecallHit {
  /** Share of the query words the hit contains, from 0.5 up to 1. */
  score: number;
}

export interface RecallContext {
  /** The project root, validated. */
  root: string;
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
}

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

/** The memory index answers for the given kinds; null when it cannot be used, so the keyword reader runs instead. */
async function memoryIndexHits(ctx: RecallContext, kinds: MemoryKind[], scope: RecallScope): Promise<RecallHit[] | null> {
  const search = await searchMemoryWiki(ctx.root, ctx.query, { kinds, limit: ctx.limit, mode: 'any' });
  if (!search) return null;
  return search.matches.map((match) => ({
    scope,
    ref: match.doc.id,
    text: `${match.doc.title}. ${match.preview.text}`,
  }));
}

async function notepadReader(ctx: RecallContext): Promise<RecallHit[]> {
  if (memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['notepad'], 'notepad');
    if (hits) return hits;
  }
  const lines = (readNotepad(ctx.root) ?? '').split('\n').map((line) => line.trim());
  return lines
    .map((text, index) => ({ scope: 'notepad' as const, ref: `notepad:line ${index + 1}`, text }))
    .filter((hit) => hit.text !== '' && !hit.text.startsWith('#'));
}

async function projectMemoryReader(ctx: RecallContext): Promise<RecallHit[]> {
  if (memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['note', 'directive'], 'project-memory');
    if (hits) return hits;
  }
  const memory = await loadProjectMemory(resolveProjectMemoryRoot(ctx.root));
  if (!memory) return [];
  return leafStrings(memory).map((leaf) => ({ scope: 'project-memory' as const, ref: leaf.ref, text: leaf.text }));
}

async function wikiReader(ctx: RecallContext): Promise<RecallHit[]> {
  if (memoryIndexEnabled()) {
    const hits = await memoryIndexHits(ctx, ['wiki'], 'wiki');
    if (hits) return hits;
  }
  const resolved = resolveWikiRoot(ctx.workingDirectory);
  if (!resolved.ok) throw resolved.error;
  return queryWiki(resolved.root, ctx.query, { limit: ctx.limit }).map((match) => ({
    scope: 'wiki' as const,
    ref: `wiki:${match.page.filename.replace(/\.md$/, '')}`,
    text: `${match.page.frontmatter.title}. ${match.snippet}`,
  }));
}

async function sharedMemoryReader(ctx: RecallContext): Promise<RecallHit[]> {
  if (!isSharedMemoryEnabled()) return [];
  const hits: RecallHit[] = [];
  for (const namespace of listNamespaces(ctx.root)) {
    for (const item of listEntries(namespace, ctx.root)) {
      const entry = readEntry(namespace, item.key, ctx.root);
      if (entry) hits.push({ scope: 'shared-memory', ref: `shared-memory:${namespace}/${item.key}`, text: `${item.key}: ${JSON.stringify(entry.value)}` });
    }
  }
  return hits;
}

async function outputsReader(ctx: RecallContext): Promise<RecallHit[]> {
  const store = openStore(OUTPUT_INDEX_NAME, { stateRoot: getOmcRoot(ctx.root), retentionDays: OUTPUT_RETENTION_DAYS });
  if (!store) throw new Error(ftsStoreUnavailableReason() ?? 'the output index is unavailable');
  try {
    return searchOutputs(store, ctx.query, { limit: ctx.limit }).map((hit) => ({ scope: 'outputs' as const, ref: `output:${hit.sha}`, text: hit.text }));
  } finally {
    closeStore(store);
  }
}

async function sessionsReader(ctx: RecallContext): Promise<RecallHit[]> {
  const report = await searchSessionHistory({ query: ctx.query, limit: ctx.limit, workingDirectory: ctx.root });
  return report.results.map((result) => ({ scope: 'sessions' as const, ref: `session:${result.sessionId}`, text: result.excerpt }));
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

/**
 * Searches the chosen scopes in parallel and merges the answers: a hit needs at least half of the query words, project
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
  const ctx: RecallContext = {
    root,
    workingDirectory: args.workingDirectory,
    query: args.query,
    limit: Math.min(limit * STORE_FETCH_FACTOR, STORE_FETCH_MAX),
  };
  const minimum = Math.ceil(queryWords.length / 2);

  const outcomes = await Promise.all(scopes.map(async (scope) => {
    try {
      const hits = await runScope(readers[scope], ctx);
      const kept = hits.flatMap((hit): RankedRecallHit[] => {
        const hitWords = new Set(wordsOf(hit.text));
        const matched = queryWords.filter((word) => hitWords.has(word)).length;
        return matched >= minimum ? [{ scope, ref: hit.ref, text: hit.text, score: matched / queryWords.length }] : [];
      });
      return { scope, kept, failed: false };
    } catch {
      return { scope, kept: [] as RankedRecallHit[], failed: true };
    }
  }));

  const ranked = outcomes
    .flatMap((outcome) => outcome.kept)
    .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] || b.score - a.score);
  const seen = new Set<string>();
  const hits: RankedRecallHit[] = [];
  for (const hit of ranked) {
    const key = normalizedKey(hit.text);
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push(hit);
  }
  return {
    hits: hits.slice(0, limit),
    scopeErrors: outcomes.filter((outcome) => outcome.failed).map((outcome) => outcome.scope),
  };
}

/** The reply text: one block per hit with its scope, ref and score, then scope_errors when a scope failed. */
export function formatRecall(query: string, result: RecallResult): string {
  const errors = result.scopeErrors.length > 0 ? `scope_errors:${JSON.stringify(result.scopeErrors)}` : '';
  if (result.hits.length === 0) {
    return [`recall_search: no hit for "${query}"`, errors].filter(Boolean).join('\n');
  }
  const lead = `recall_search: ${result.hits.length} hit(s) for "${query}"`;
  const reserved = bytes(lead) + (errors ? bytes(errors) + 1 : 0);
  const share = Math.floor((REPLY_MAX_BYTES - reserved) / result.hits.length);
  const blocks = result.hits.map((hit, index) => {
    const head = `[${index + 1}] scope=${hit.scope} ref=${hit.ref} score=${hit.score.toFixed(2)}`;
    return `${head}\n${capBytes(hit.text, Math.max(0, share - bytes(head) - 1))}`;
  });
  return capBytes([lead, errors, ...blocks].filter(Boolean).join('\n'), REPLY_MAX_BYTES);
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
