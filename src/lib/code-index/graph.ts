/**
 * Queries over the code index: lexical search with the enclosing definition of a line. Each result says how it was found:
 * `name-match` when a definition name matches a word of the request, `text` when only the text of a window or a signature
 * does.
 */

import type { Database } from 'better-sqlite3';
import { isAbsolute, relative } from 'path';
import { searchSemantic as runSemanticSearch, type SemanticSearchResult } from '../../features/semantic-index/search.js';
import { defsInFile, enclosingDef, nameWords, searchChunks, searchTerms, windowAt, type ChunkRow } from './store.js';

export type Epistemic = 'name-match' | 'text';

export interface CodeItem {
  path: string;
  line: number;
  endLine: number;
  kind: 'def' | 'text';
  name: string | null;
  parent: string | null;
  signature: string | null;
  score: number;
  epistemic: Epistemic;
  sources: Array<'lexical' | 'semantic'>;
}

/** Candidates read from the FTS table before the scores are computed. */
const CANDIDATE_POOL = 1000;
/** Semantic hits below this cosine similarity are not results. */
export const SEMANTIC_MIN_SCORE = 0.4;
const SEMANTIC_HIT_LIMIT = 50;
/** Constant of reciprocal rank fusion (RRF): an item at rank r adds 1 / (RRF_K + r). */
const RRF_K = 60;
export const SEMANTIC_OFF_MESSAGE = 'The semantic index is off. Set OMC_SEMANTIC_INDEX=1 and restart the MCP server.';

function nameTokens(name: string | null): string[] {
  if (name === null) return [];
  const words = nameWords(name)
    .split(' ')
    .filter((word) => word !== '');
  return [...words, name.toLowerCase()];
}

/** A name word that starts with a request term is a name match (2 points); a term found elsewhere scores 1. */
function scoreChunk(chunk: ChunkRow, terms: string[]): { score: number; nameHit: boolean } {
  const tokens = nameTokens(chunk.name);
  const body = chunk.body.toLowerCase();
  let score = 0;
  let nameHit = false;
  for (const term of terms) {
    if (tokens.some((token) => token.startsWith(term))) {
      score += 2;
      nameHit = true;
    } else if (body.includes(term)) {
      score += 1;
    }
  }
  return { score, nameHit };
}

function toItem(chunk: ChunkRow, score: number, epistemic: Epistemic): CodeItem {
  return {
    path: chunk.path,
    line: chunk.startLine,
    endLine: chunk.endLine,
    kind: chunk.kind,
    name: chunk.name,
    parent: chunk.parent,
    signature: chunk.signature,
    score,
    epistemic,
    sources: ['lexical'],
  };
}

/**
 * Definitions and text windows whose words match the request, best first. An empty request, or one with only stop
 * words, finds nothing.
 */
export function lexicalSearch(
  db: Database,
  query: string,
  options: { limit: number; defsOnly?: boolean; path?: string },
): CodeItem[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const match = terms.map((term) => `"${term}"*`).join(' OR ');
  const scored: Array<{ chunk: ChunkRow; score: number; nameHit: boolean }> = [];
  for (const chunk of searchChunks(db, match, CANDIDATE_POOL, options.path ?? null)) {
    if (options.defsOnly && chunk.kind !== 'def') continue;
    const { score, nameHit } = scoreChunk(chunk, terms);
    if (score > 0) scored.push({ chunk, score, nameHit });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.chunk.path < b.chunk.path ? -1 : a.chunk.path > b.chunk.path ? 1 : 0) ||
      a.chunk.startLine - b.chunk.startLine,
  );
  return scored.slice(0, options.limit).map(({ chunk, score, nameHit }) => toItem(chunk, score, nameHit ? 'name-match' : 'text'));
}

/** The innermost definition at file:line, or else the text window that contains the line. Null when neither exists. */
export function enclosingAt(db: Database, file: string, line: number): CodeItem | null {
  const def = enclosingDef(db, file, line);
  if (def !== null) return toItem(def, 0, 'name-match');
  const window = windowAt(db, file, line);
  return window === null ? null : toItem(window, 0, 'text');
}

export type SearchMode = 'lexical' | 'semantic' | 'hybrid';

export interface CodeSearchInput {
  query: string;
  mode: SearchMode;
  limit: number;
  path?: string;
}

export interface CodeSearchDeps {
  /** The semantic search; the default reads the semantic index. Tests pass a fake here. */
  searchSemantic?: (query: string, options: { root: string; limit?: number; path?: string }) => Promise<SemanticSearchResult>;
}

export interface CodeSearchAnswer {
  op: 'code_search';
  scope: { query: string; mode: SearchMode; path: string | null };
  data: CodeItem[];
  notice?: string;
}

/**
 * Results of a request in one of three modes. lexical: the words of the request. semantic: the chunks the semantic index
 * ranks above 0.4, each reported as the definition that covers it. hybrid: both lists fused by reciprocal rank fusion; a
 * disabled semantic index leaves the lexical results, with a notice. Throws in semantic mode when the index is off.
 */
export async function searchCode(
  root: string,
  db: Database,
  input: CodeSearchInput,
  deps: CodeSearchDeps = {},
): Promise<CodeSearchAnswer> {
  const search = deps.searchSemantic ?? runSemanticSearch;
  const path = input.path === undefined ? undefined : relativePath(input.path);
  const scope = { query: input.query, mode: input.mode, path: path ?? null };
  const inPath = (item: CodeItem): boolean => path === undefined || item.path.startsWith(path);
  const lexical =
    input.mode === 'semantic' ? [] : lexicalSearch(db, input.query, { limit: CANDIDATE_POOL, path }).filter(inPath);
  if (input.mode === 'lexical') {
    return { op: 'code_search', scope, data: lexical.slice(0, input.limit) };
  }

  const result = await search(input.query, { root, limit: SEMANTIC_HIT_LIMIT, path });
  if (result.state === 'disabled') {
    if (input.mode === 'semantic') throw new Error(SEMANTIC_OFF_MESSAGE);
    return {
      op: 'code_search',
      scope,
      data: lexical.slice(0, input.limit),
      notice: 'The semantic index is off, so these are lexical results only. Set OMC_SEMANTIC_INDEX=1 to add semantic matches.',
    };
  }
  const semantic =
    result.state === 'ok'
      ? result.hits.filter((hit) => hit.score >= SEMANTIC_MIN_SCORE).map((hit) => semanticItem(db, hit))
      : [];
  return {
    op: 'code_search',
    scope,
    data: fuse([lexical, semantic], input.limit),
    notice: result.state === 'empty' ? 'The semantic index is empty. Run `omc index build` in the project first.' : undefined,
  };
}

/**
 * A semantic hit as the definition that overlaps its lines most. A hit outside every definition keeps its own lines.
 * The hit is a chunk, and a chunk need not start on a declaration, so the first line alone can miss the definition.
 */
function semanticItem(db: Database, hit: { path: string; startLine: number; endLine: number; score: number }): CodeItem {
  const base = bestOverlappingDef(db, hit.path, hit.startLine, hit.endLine);
  return {
    path: base?.path ?? hit.path,
    line: base?.startLine ?? hit.startLine,
    endLine: base?.endLine ?? hit.endLine,
    kind: base?.kind ?? 'text',
    name: base?.name ?? null,
    parent: base?.parent ?? null,
    signature: base?.signature ?? null,
    score: hit.score,
    epistemic: 'text',
    sources: ['semantic'],
  };
}

/**
 * The definition of the file that overlaps [startLine, endLine] best. A definition lying wholly inside the lines beats the
 * definition that encloses it, so a chunk holding a method and the gap after it gives the method, not the class around it.
 * Otherwise the larger overlap wins; among equals the innermost definition, then the earlier one. Null when none overlaps.
 */
function bestOverlappingDef(db: Database, path: string, startLine: number, endLine: number): ChunkRow | null {
  let best: ChunkRow | null = null;
  let bestOverlap = 0;
  for (const def of defsInFile(db, path)) {
    const overlap = Math.min(def.endLine, endLine) - Math.max(def.startLine, startLine) + 1;
    if (overlap <= 0) continue;
    const replace =
      best === null ||
      insideEnclosed(def, best, startLine, endLine) ||
      (!insideEnclosed(best, def, startLine, endLine) &&
        (overlap !== bestOverlap ? overlap > bestOverlap : def.endLine - def.startLine < best.endLine - best.startLine));
    if (replace) {
      best = def;
      bestOverlap = overlap;
    }
  }
  return best;
}

/**
 * Whether `inner` lies wholly inside [startLine, endLine], `outer` strictly encloses it, and `outer` does not lie wholly
 * inside [startLine, endLine] too. A chunk holding a whole class with its methods gives the class, not a method.
 */
function insideEnclosed(inner: ChunkRow, outer: ChunkRow, startLine: number, endLine: number): boolean {
  const enclosed =
    outer.startLine <= inner.startLine &&
    inner.endLine <= outer.endLine &&
    (outer.startLine < inner.startLine || inner.endLine < outer.endLine);
  const within = (def: ChunkRow): boolean => def.startLine >= startLine && def.endLine <= endLine;
  return enclosed && within(inner) && !within(outer);
}

/** A path as the index stores it: no leading `./`, forward slashes. The root `.` is the empty prefix, which selects every file. */
export function relativePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\.$/, '');
}

/** A path given to a tool, absolute or relative to root, as the index stores it. */
export function indexPath(root: string, path: string): string {
  return relativePath(isAbsolute(path) ? relative(root, path) : path);
}

/** Reciprocal rank fusion of ranked lists. An item found by both lists keeps the name-match when either list has it. */
function fuse(lists: CodeItem[][], limit: number): CodeItem[] {
  const merged = new Map<string, { item: CodeItem; score: number }>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((item, index) => {
      const key = `${item.path}:${item.line}:${item.endLine}`;
      if (seen.has(key)) return;
      seen.add(key);
      const contribution = 1 / (RRF_K + index + 1);
      const entry = merged.get(key);
      if (entry === undefined) {
        merged.set(key, { item: { ...item, sources: [...item.sources] }, score: contribution });
        return;
      }
      entry.score += contribution;
      for (const source of item.sources) {
        if (!entry.item.sources.includes(source)) entry.item.sources.push(source);
      }
      if (item.epistemic === 'name-match') entry.item.epistemic = 'name-match';
    });
  }
  return [...merged.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.item.path < b.item.path ? -1 : a.item.path > b.item.path ? 1 : 0) ||
        a.item.line - b.item.line,
    )
    .slice(0, limit)
    .map(({ item, score }) => ({ ...item, score: Math.round(score * 10000) / 10000 }));
}
