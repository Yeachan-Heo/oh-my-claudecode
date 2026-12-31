/**
 * Ranks memory candidates for one search: which entries are in force, how well each matches the query words and
 * their trigram fragments, which group it belongs to, and which duplicates to drop. The module is pure: it reads no
 * disk or database, calls no network and no model. The caller loads the candidates and renders the hits.
 */

/** Field weights, as the BM25 weights of memory-index.ts: title, alias, tag, body. A title or alias outweighs the body. */
const TITLE_WEIGHT = 8;
const ALIAS_WEIGHT = 6;
const TAG_WEIGHT = 4;
const BODY_WEIGHT = 1;

/**
 * A query term found only through trigram fragments (inflection, typo) counts this share of its word weight.
 * Starting value; the measurement sets it.
 */
const FRAGMENT_FACTOR = 0.5;
/** Share of a term's trigrams that must appear in a field for a fragment match. Starting value; the measurement sets it. */
const FRAGMENT_MIN_SHARE = 0.5;
/** Score (0 to 1) a hit needs to be returned. Starting value; the measurement sets it. */
const MIN_SCORE = 0.125;
/** Score a hit from another project needs to be returned. Starting value; the measurement sets it. */
const OTHER_PROJECT_MIN_SCORE = 0.5;
/** Most hits from other projects in one answer. Starting value; the measurement sets it. */
const OTHER_PROJECT_LIMIT = 2;
/** Age in days at which the score of a working note halves. Starting value; the measurement sets it. */
const NOTE_HALF_LIFE_DAYS = 90;

const DAY_MS = 86_400_000;

/** A CJK ideograph, kana or Hangul syllable. Same ranges as memory-index.ts. */
const CJK_CHAR = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;
/** A CJK run, or a letter and digit run with no CJK character. Same pattern as memory-index.ts. */
const TOKEN_RUN = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+|(?:(?![\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF])[\p{L}\p{N}])+/gu;

export type MemoryRankScope = 'project' | 'team' | 'global';
/** Notes and the notepad are working entries: their score falls with age. Wiki pages never lose score with age. */
export type MemoryRankKind = 'wiki' | 'claude' | 'directive' | 'note' | 'notepad' | 'session';
export type MemoryRankGroup = 'project' | 'team' | 'global' | 'other' | 'session';

/** Result order of the groups: current project, team, global library, other projects, session evidence. */
const GROUP_ORDER: readonly MemoryRankGroup[] = ['project', 'team', 'global', 'other', 'session'];

export interface MemoryRankCandidate {
  id: string;
  /** Project the entry belongs to; null for the global library. */
  project: string | null;
  scope: MemoryRankScope;
  kind: MemoryRankKind;
  title: string;
  aliases: readonly string[];
  tags: readonly string[];
  body: string;
  /** Date written, YYYY-MM-DD. */
  created: string;
  /** Date the decision starts, YYYY-MM-DD. Defaults to `created`. */
  validFrom?: string;
  /** Date the decision ends, YYYY-MM-DD. From that day it is not a normal result. */
  validUntil?: string;
  /** Date the replacing entry took effect, YYYY-MM-DD. Set when a newer entry replaces this one. */
  replacedOn?: string;
  /** A withdrawn entry is never returned. */
  withdrawn?: boolean;
  /** Similarity from the caller's vectors, 0 to 1. It orders hits that match words; it never makes a hit. */
  meaning?: number;
}

export interface MemoryRankQuery {
  text: string;
  /** Identifier of the current project. */
  project: string;
  /** Today's date, YYYY-MM-DD. Passed in so the module stays pure. */
  today: string;
  /** Answer for this date, YYYY-MM-DD: the entries in force on it. Without it, replaced entries are not returned. */
  asOf?: string;
}

export interface MemoryRankReason {
  /** Query terms that match a word of the entry exactly. */
  words: string[];
  /** Query terms that match only through trigram fragments. */
  fragments: string[];
  /** Vector similarity from the candidate, or null when the caller gave none. */
  meaning: number | null;
}

export interface MemoryRankHit {
  candidate: MemoryRankCandidate;
  group: MemoryRankGroup;
  /** Score from 0 to 1, after age. */
  score: number;
  reason: MemoryRankReason;
}

/**
 * Search tokens of raw text, in order. Same split as `tokensOf` in memory-index.ts, which the index and the queries
 * use; the test compares the two. A letter and digit run is folded. A CJK run gives, for each character, the
 * character and the bigram that starts at it.
 */
export function searchTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(TOKEN_RUN)) {
    const run = match[0];
    if (CJK_CHAR.test(run)) {
      for (let i = 0; i < run.length; i++) {
        tokens.push(run[i]);
        if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
      }
    } else {
      tokens.push(...(fold(run).match(/[\p{L}\p{N}]+/gu) ?? []));
    }
  }
  return tokens;
}

/** Same folding as `foldText` in memory-index.ts: lowercase, no diacritics, `ł` as `l`. */
function fold(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l');
}

/** Three-character substrings of a word, as the trigram table of fts-store.mjs. CJK tokens have none. */
function trigramsOf(token: string): Set<string> {
  const grams = new Set<string>();
  if (CJK_CHAR.test(token)) return grams;
  const chars = Array.from(token);
  for (let i = 0; i + 3 <= chars.length; i++) grams.add(chars.slice(i, i + 3).join(''));
  return grams;
}

/** The words and trigrams of one field, all of its texts together. */
interface Field {
  weight: number;
  words: Set<string>;
  trigrams: Set<string>;
}

function fieldOf(weight: number, texts: readonly string[]): Field {
  const words = new Set<string>();
  const trigrams = new Set<string>();
  for (const text of texts) {
    for (const token of searchTokens(text)) {
      words.add(token);
      for (const gram of trigramsOf(token)) trigrams.add(gram);
    }
  }
  return { weight, words, trigrams };
}

/** Share of `grams` that appear in `present`. */
function shareOf(grams: Set<string>, present: Set<string>): number {
  let hit = 0;
  for (const gram of grams) if (present.has(gram)) hit++;
  return hit / grams.size;
}

interface TermMatch {
  /** Sum of the best field weight of each matched term, divided by the largest possible sum: 0 to 1. */
  ratio: number;
  words: string[];
  fragments: string[];
}

function matchTerms(terms: readonly string[], fields: readonly Field[]): TermMatch {
  let sum = 0;
  const words: string[] = [];
  const fragments: string[] = [];
  for (const term of terms) {
    const grams = trigramsOf(term);
    let best = 0;
    let exact = false;
    for (const field of fields) {
      let value = 0;
      let isExact = false;
      if (field.words.has(term)) {
        value = field.weight;
        isExact = true;
      } else if (grams.size > 0 && shareOf(grams, field.trigrams) >= FRAGMENT_MIN_SHARE) {
        value = field.weight * FRAGMENT_FACTOR;
      }
      if (value > best) {
        best = value;
        exact = isExact;
      }
    }
    if (best === 0) continue;
    sum += best;
    (exact ? words : fragments).push(term);
  }
  return { ratio: sum / (TITLE_WEIGHT * terms.length), words, fragments };
}

/**
 * An entry is in force on the query date when it has started, has not ended and has not been replaced by then.
 * Without a date, a replaced entry is never a normal result. A withdrawn entry never is, with or without a date.
 */
function inForce(candidate: MemoryRankCandidate, query: MemoryRankQuery): boolean {
  if (candidate.withdrawn) return false;
  if (query.asOf === undefined && candidate.replacedOn !== undefined) return false;
  const at = query.asOf ?? query.today;
  if ((candidate.validFrom ?? candidate.created) > at) return false;
  if (candidate.validUntil !== undefined && at >= candidate.validUntil) return false;
  if (candidate.replacedOn !== undefined && at >= candidate.replacedOn) return false;
  return true;
}

/** Working notes lose score with age; decisions and wiki pages keep it. */
function ageFactor(candidate: MemoryRankCandidate, at: string): number {
  if (candidate.kind !== 'note' && candidate.kind !== 'notepad') return 1;
  const days = Math.max(0, (Date.parse(at) - Date.parse(candidate.created)) / DAY_MS);
  return 0.5 ** (days / NOTE_HALF_LIFE_DAYS);
}

function groupOf(candidate: MemoryRankCandidate, project: string): MemoryRankGroup {
  if (candidate.kind === 'session') return 'session';
  if (candidate.scope === 'global') return 'global';
  if (candidate.project !== project) return 'other';
  return candidate.scope === 'team' ? 'team' : 'project';
}

/** Two entries with the same body text are one entry. An empty body is never a duplicate of another. */
function dedupeKey(candidate: MemoryRankCandidate): string {
  const tokens = searchTokens(candidate.body).join(' ');
  return tokens === '' ? `id:${candidate.id}` : `body:${tokens}`;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareHits(a: MemoryRankHit, b: MemoryRankHit): number {
  return (
    GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) ||
    b.score - a.score ||
    (b.reason.meaning ?? -1) - (a.reason.meaning ?? -1) ||
    compareText(a.candidate.id, b.candidate.id)
  );
}

/** The wiki copy of a shared text wins over the Claude Code copy, whatever its score. */
function preference(hit: MemoryRankHit): number {
  return hit.candidate.kind === 'wiki' ? 0 : 1;
}

/**
 * Ranks the candidates for a query. Returns the hits in group order, then by score, meaning and id. Returns nothing
 * for a query with no words. Replaced and withdrawn entries are returned only in the history, never here.
 */
export function rankMemory(query: MemoryRankQuery, candidates: readonly MemoryRankCandidate[]): MemoryRankHit[] {
  const terms = [...new Set(searchTokens(query.text))];
  if (terms.length === 0) return [];
  const at = query.asOf ?? query.today;

  const hits: MemoryRankHit[] = [];
  for (const candidate of candidates) {
    if (!inForce(candidate, query)) continue;
    const group = groupOf(candidate, query.project);
    const fields = [
      fieldOf(TITLE_WEIGHT, [candidate.title]),
      fieldOf(ALIAS_WEIGHT, candidate.aliases),
      fieldOf(TAG_WEIGHT, candidate.tags),
      fieldOf(BODY_WEIGHT, [candidate.body]),
    ];
    const match = matchTerms(terms, fields);
    const score = match.ratio * ageFactor(candidate, at);
    // Written as a negated comparison so that a NaN score is rejected.
    if (!(score >= (group === 'other' ? OTHER_PROJECT_MIN_SCORE : MIN_SCORE))) continue;
    hits.push({
      candidate,
      group,
      score,
      reason: { words: match.words, fragments: match.fragments, meaning: candidate.meaning ?? null },
    });
  }

  hits.sort((a, b) => preference(a) - preference(b) || compareHits(a, b));
  const seen = new Set<string>();
  const unique: MemoryRankHit[] = [];
  for (const hit of hits) {
    const key = dedupeKey(hit.candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hit);
  }

  unique.sort(compareHits);
  const result: MemoryRankHit[] = [];
  let otherCount = 0;
  for (const hit of unique) {
    if (hit.group === 'other') {
      otherCount++;
      if (otherCount > OTHER_PROJECT_LIMIT) continue;
    }
    result.push(hit);
  }
  return result;
}
