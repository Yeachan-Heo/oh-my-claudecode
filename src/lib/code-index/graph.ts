/**
 * Queries over the code index: lexical search with the enclosing definition of a line. Each result says how it was found:
 * `name-match` when a definition name matches a word of the request, `text` when only the text of a window or a signature
 * does.
 */

import type { Database } from 'better-sqlite3';
import { enclosingDef, searchChunks, searchTerms, windowAt, type ChunkRow } from './store.js';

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

function nameTokens(name: string | null): string[] {
  if (name === null) return [];
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_$]+/g, ' ')
    .toLowerCase()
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
export function lexicalSearch(db: Database, query: string, options: { limit: number; defsOnly?: boolean }): CodeItem[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const match = terms.map((term) => `"${term}"*`).join(' OR ');
  const scored: Array<{ chunk: ChunkRow; score: number; nameHit: boolean }> = [];
  for (const chunk of searchChunks(db, match, CANDIDATE_POOL)) {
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
