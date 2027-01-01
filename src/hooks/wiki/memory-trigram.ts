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

function matchPage(key: string, text: string, words: string[], match: TrigramFilter['match']): TrigramHit | null {
  const tokens = text.split(' ').map((token) => new Set(trigramsOf(token)));
  const matched: string[] = [];
  let score = 0;
  for (const word of words) {
    const grams = trigramsOf(word);
    let best = 0;
    for (const token of tokens) {
      const shared = grams.filter((gram) => token.has(gram)).length;
      best = Math.max(best, shared / grams.length);
    }
    if (best >= MIN_WORD_SHARE) {
      matched.push(word);
      score += best;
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
 * three characters matches nothing. Returns `supported: false` when the index has no trigram table.
 */
export function searchTrigrams(db: TrigramDatabase, query: string, filter: TrigramFilter, limit: number): TrigramSearch {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
  if (!hasTable(db)) return { supported: false, reason: NO_TABLE_REASON };
  const words = queryWords(query);
  if (words.length === 0) return { supported: true, hits: [] };
  const grams = new Set(words.flatMap((word) => trigramsOf(word)));
  const candidates = db
    .prepare(`SELECT doc_key, text FROM ${TABLE} WHERE ${TABLE} MATCH ?`)
    .all([...grams].map((gram) => `"${gram}"`).join(' OR ')) as Array<{ doc_key: string; text: string }>;
  const hits: TrigramHit[] = [];
  for (const row of candidates) {
    const hit = matchPage(row.doc_key, row.text, words, filter.match);
    if (hit) hits.push(hit);
  }
  hits.sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { supported: true, hits: hits.slice(0, limit) };
}
