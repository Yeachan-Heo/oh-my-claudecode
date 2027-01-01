/**
 * Trigram index over the memory pages: an FTS5 table with the trigram tokenizer that holds the search tokens of each
 * page, folded the way foldText folds them (tokensOf in memory-index.ts). A query word of at least three characters
 * matches a page when one of the page's tokens shares at least half of the word's character trigrams, so inflections
 * and one-letter typos still match. Words shorter than three characters, and CJK runs, match nothing here: the word
 * index serves them.
 *
 * Works on both SQLite engines of the stores, better-sqlite3 and node:sqlite. An engine without the trigram tokenizer
 * gets an explicit `supported: false` result instead of an error.
 */

import { tokensOf } from './memory-index.js';

/** The part of a SQLite connection this index uses. better-sqlite3 and node:sqlite both provide it. */
export interface TrigramDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: Array<string | number>): unknown;
    all(...params: Array<string | number>): unknown[];
  };
}

export const trigramSchema = "CREATE VIRTUAL TABLE IF NOT EXISTS memory_trigram USING fts5(text, doc_key UNINDEXED, tokenize = 'trigram')";

export interface TrigramDoc {
  /** Key returned in the hits, such as the public id of a page. */
  key: string;
  /** Raw text of the page; its fields joined with newlines. */
  text: string;
}

/** `any`: a hit needs at least one query word. `all`: a hit needs every query word. */
export interface TrigramFilter {
  match: 'any' | 'all';
}

export interface TrigramHit {
  key: string;
  /** Sum over the matched words of the share of the word's trigrams found in one token; 1 when one token has them all. */
  score: number;
  /** The query words this hit matches. */
  words: string[];
}

export type TrigramStatus = { supported: true } | { supported: false; reason: string };
export type TrigramSearch = { supported: true; hits: TrigramHit[] } | { supported: false; reason: string };

const TRIGRAM_CHARS = 3;
const MIN_WORD_CHARS = TRIGRAM_CHARS;
/** A token matches a query word when it shares at least this share of the word's trigrams. */
const MIN_WORD_SHARE = 0.5;
/**
 * Most candidate pages scored by one search. The candidates are the pages sharing a trigram with the query; those past this
 * cap are left out, best bm25 rank first. A wiki with no more candidates than this gets every one of them scored.
 */
export const MAX_SCORED_PAGES = 1000;
/**
 * Most distinct query words a search uses, in query order. `any` matches only these words. `all` still requires every word,
 * and its candidate pages come from these words alone.
 */
export const MAX_QUERY_WORDS = 32;
const TABLE = 'memory_trigram';
const MISSING_TOKENIZER = /unknown tokenizer: trigram/i;
const UNSUPPORTED_REASON = 'the SQLite engine has no FTS5 trigram tokenizer';
const NO_TABLE_REASON = 'the index has no trigram table: the SQLite engine lacks the trigram tokenizer, or the index predates it';

function createTable(db: TrigramDatabase): TrigramStatus {
  try {
    db.exec(trigramSchema);
    return { supported: true };
  } catch (error) {
    if (error instanceof Error && MISSING_TOKENIZER.test(error.message)) return { supported: false, reason: UNSUPPORTED_REASON };
    throw error;
  }
}

function hasTable(db: TrigramDatabase): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").all(TABLE).length > 0;
}

/** Distinct character trigrams of a word, counted in code points. */
function trigramsOf(word: string): string[] {
  const chars = Array.from(word);
  const found = new Set<string>();
  for (let i = 0; i + TRIGRAM_CHARS <= chars.length; i++) found.add(chars.slice(i, i + TRIGRAM_CHARS).join(''));
  return [...found];
}

/** Distinct search words of a query: its tokens with at least three characters. */
function queryWords(query: string): string[] {
  const words = new Set<string>();
  for (const token of tokensOf(query)) {
    if (Array.from(token).length >= MIN_WORD_CHARS) words.add(token);
  }
  return [...words];
}

/** The query words with their trigrams inverted, and the scratch arrays of one search. */
interface QueryPlan {
  words: string[];
  /** Distinct trigrams of the query words, each with the indexes of the words that contain it. */
  wordsByGram: Map<string, number[]>;
  /** Number of distinct trigrams of each word. */
  gramCounts: number[];
  /** Best share of a word's trigrams found in one token of the page being scored. */
  best: Float64Array;
  /** Trigrams of each word found in the token being scored. */
  shared: Uint32Array;
  /** Indexes of the words whose `shared` count is above zero in the token being scored. */
  touched: Uint32Array;
}

function planQuery(words: string[]): QueryPlan {
  const wordsByGram = new Map<string, number[]>();
  const gramCounts = words.map((word, index) => {
    const grams = trigramsOf(word);
    for (const gram of grams) {
      const list = wordsByGram.get(gram);
      if (list) list.push(index);
      else wordsByGram.set(gram, [index]);
    }
    return grams.length;
  });
  return {
    words,
    wordsByGram,
    gramCounts,
    best: new Float64Array(words.length),
    shared: new Uint32Array(words.length),
    touched: new Uint32Array(words.length),
  };
}

/**
 * Score one page. Each distinct token is read once: its trigrams are looked up in the inverted query index, which counts
 * the shared trigrams of every word that has them. A token therefore costs its own trigrams, not words times tokens.
 */
function matchPage(key: string, text: string, plan: QueryPlan, match: TrigramFilter['match']): TrigramHit | null {
  const { words, wordsByGram, gramCounts, best, shared, touched } = plan;
  best.fill(0);
  const seenTokens = new Set<string>();
  const seenGrams = new Set<string>();
  for (const token of text.split(' ')) {
    if (seenTokens.has(token)) continue;
    seenTokens.add(token);
    const chars = Array.from(token);
    seenGrams.clear();
    let touchedCount = 0;
    for (let i = 0; i + TRIGRAM_CHARS <= chars.length; i++) {
      let gram = '';
      for (let j = 0; j < TRIGRAM_CHARS; j++) gram += chars[i + j];
      if (seenGrams.has(gram)) continue;
      seenGrams.add(gram);
      const list = wordsByGram.get(gram);
      if (!list) continue;
      for (const word of list) {
        if (shared[word] === 0) touched[touchedCount++] = word;
        shared[word] += 1;
      }
    }
    for (let t = 0; t < touchedCount; t++) {
      const word = touched[t];
      const share = shared[word] / gramCounts[word];
      if (share > best[word]) best[word] = share;
      shared[word] = 0;
    }
  }
  const matched: string[] = [];
  let score = 0;
  for (let word = 0; word < words.length; word++) {
    if (best[word] >= MIN_WORD_SHARE) {
      matched.push(words[word]);
      score += best[word];
    }
  }
  const accepted = match === 'all' ? matched.length === words.length : matched.length > 0;
  return accepted ? { key, score, words: matched } : null;
}

/**
 * Index the pages into the trigram table, creating it when missing. Call it on the file of a new index, inside the
 * caller's transaction: rows are appended, not replaced. Returns `supported: false` when the engine has no trigram
 * tokenizer; nothing is written then. Other SQLite errors are thrown.
 */
export function insertTrigrams(db: TrigramDatabase, docs: readonly TrigramDoc[]): TrigramStatus {
  const status = createTable(db);
  if (!status.supported) return status;
  const insert = db.prepare(`INSERT INTO ${TABLE} (text, doc_key) VALUES (?, ?)`);
  for (const doc of docs) insert.run(tokensOf(doc.text).join(' '), doc.key);
  return { supported: true };
}

/**
 * Pages whose tokens match the query words, best first (score, then key), at most `limit`. A query with no word of
 * three characters matches nothing. Only the first MAX_QUERY_WORDS distinct words are searched, in query order; with
 * `all` every word is still required. At most MAX_SCORED_PAGES candidate pages are scored, best bm25 rank first. Returns
 * `supported: false` when the index has no trigram table.
 */
export function searchTrigrams(db: TrigramDatabase, query: string, filter: TrigramFilter, limit: number): TrigramSearch {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
  if (!hasTable(db)) return { supported: false, reason: NO_TABLE_REASON };
  const words = queryWords(query);
  if (words.length === 0) return { supported: true, hits: [] };
  // A page that has every word also has a trigram of the first word, so the leading words find every page `all` can accept.
  const leading = words.slice(0, MAX_QUERY_WORDS);
  const plan = planQuery(filter.match === 'any' ? leading : words);
  const match = [...new Set(leading.flatMap(trigramsOf))].map((gram) => `"${gram}"`).join(' OR ');
  const candidates = db
    .prepare(`SELECT doc_key, text FROM ${TABLE} WHERE ${TABLE} MATCH ? ORDER BY rank LIMIT ?`)
    .all(match, MAX_SCORED_PAGES) as Array<{ doc_key: string; text: string }>;
  const hits: TrigramHit[] = [];
  for (const row of candidates) {
    const hit = matchPage(row.doc_key, row.text, plan, filter.match);
    if (hit) hits.push(hit);
  }
  hits.sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { supported: true, hits: hits.slice(0, limit) };
}
