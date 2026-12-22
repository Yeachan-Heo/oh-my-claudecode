/**
 * Semantic search over the index: embeds the query with the index's model and ranks the stored chunks by cosine
 * similarity. Returns a state instead of throwing when the feature is off or the index is empty. A provider that cannot
 * be reached is an error, so the caller can report it.
 */

import { isAbsolute, relative, sep } from 'path';
import { semanticIndexEnabled, readSemanticConfig } from './config.js';
import { embedTexts, type EmbedOptions } from './embedder.js';
import {
  chunkText,
  loadVectorRows,
  normalizeVector,
  openExistingStore,
  readAutoBuildError,
  readMeta,
  semanticIndexDbPath,
  type AutoBuildError,
} from './store.js';

export const SEARCH_SNIPPET_CHARS = 800;
const DEFAULT_LIMIT = 10;

export interface SemanticHit {
  /** Posix path relative to the project root. */
  path: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  /** Cosine similarity, from -1 to 1. */
  score: number;
  snippet: string;
}

export type SemanticSearchResult =
  | { state: 'disabled' }
  | { state: 'empty'; autoBuildError: AutoBuildError | null }
  | { state: 'ok'; hits: SemanticHit[] };

export interface SearchOptions {
  /** The project root; the index is read from its OMC state directory unless dbPath is given. */
  root: string;
  dbPath?: string;
  /** Maximum number of hits, 10 by default. */
  limit?: number;
  /** Only files whose path starts with this prefix. */
  path?: string;
  env?: NodeJS.ProcessEnv;
  embed?: EmbedOptions;
}

export async function searchSemantic(query: string, options: SearchOptions): Promise<SemanticSearchResult> {
  const env = options.env ?? process.env;
  if (!semanticIndexEnabled(env)) return { state: 'disabled' };
  const dbPath = options.dbPath ?? semanticIndexDbPath(options.root);
  const db = openExistingStore(dbPath);
  if (db === null) return { state: 'empty', autoBuildError: readAutoBuildError(dbPath) };
  try {
    const rows = loadVectorRows(db);
    if (rows.length === 0) return { state: 'empty', autoBuildError: readAutoBuildError(dbPath) };
    const meta = readMeta(db);
    const config = readSemanticConfig(env);
    if (meta !== null && meta.model !== config.model) {
      throw new Error(`the index was built with model ${meta.model}, not ${config.model}: run omc index clear first`);
    }
    const [embedded] = await embedTexts(config, [query], options.embed);
    if (meta !== null && meta.dim !== null && embedded.length !== meta.dim) {
      throw new Error(`the index holds vectors of ${meta.dim} values, the model returned ${embedded.length}: run omc index clear first`);
    }
    const queryVector = normalizeVector(embedded);
    const prefix = pathPrefix(options.path, options.root);
    const scored = rows
      .filter((row) => prefix === undefined || row.path.startsWith(prefix))
      .map((row) => ({ row, score: dot(queryVector, row.vector) }))
      .sort((a, b) => b.score - a.score);
    // A build may have replaced a chunk while the query was being embedded: such a hit is left out.
    const limit = options.limit ?? DEFAULT_LIMIT;
    const hits: SemanticHit[] = [];
    for (const { row, score } of scored) {
      if (hits.length >= limit) break;
      const text = chunkText(db, row);
      if (text === null) continue;
      hits.push({
        path: row.path,
        startLine: row.startLine,
        endLine: row.endLine,
        score,
        snippet: text.slice(0, SEARCH_SNIPPET_CHARS),
      });
    }
    return { state: 'ok', hits };
  } finally {
    db.close();
  }
}

/**
 * The prefix a path option selects, as a posix path relative to the project root. Backslashes count as separators, an
 * absolute path inside the root becomes relative to it, and `.` or an empty path selects every file.
 */
export function pathPrefix(path: string | undefined, root: string): string | undefined {
  if (path === undefined) return undefined;
  const relativePath = isAbsolute(path) ? relative(root, path) : path;
  const prefix = relativePath.split(sep).join('/').replace(/\\/g, '/').replace(/^(\.\/)+/, '');
  return prefix === '' || prefix === '.' ? undefined : prefix;
}

function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
