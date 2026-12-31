/**
 * Ranks memory candidates for one search: which entries are in force, which query words each entry matches (exact
 * words and trigram fragments), which group it belongs to, and which duplicates to drop. The module is pure: it reads
 * no disk or database, calls no network and no model. The caller loads the candidates and renders the hits.
 */

/** Field weights, as the BM25 weights of memory-index.ts: title, alias, tag, body. They order hits; they never admit one. */
const TITLE_WEIGHT = 8;
const ALIAS_WEIGHT = 6;
const TAG_WEIGHT = 4;
const BODY_WEIGHT = 1;

/**
 * A query term found only through a trigram fragment (inflection, typo) counts this share of its field weight in the
 * order. Starting value; the measurement sets it.
 */
const FRAGMENT_FACTOR = 0.5;
/**
 * Share of a term's trigrams that one word must share with it for a fragment match. The word must also share at least
 * two trigrams, or the term's only one. Starting value; the measurement sets it.
 */
const FRAGMENT_MIN_SHARE = 0.5;
/**
 * Share of the query's word weight that an entry must match to be returned. A word weighs by its rarity among the
 * entries in force (see rankMemory). Starting value; the measurement sets it.
 */
const WORD_SHARE_MIN = 0.5;
/** The same share for an entry from another project. Starting value; the measurement sets it. */
const OTHER_PROJECT_WORD_SHARE_MIN = 0.75;
/** Most hits from other projects in one answer. Starting value; the measurement sets it. */
const OTHER_PROJECT_LIMIT = 2;
/** Age in days at which the order score of a working note halves. Starting value; the measurement sets it. */
const NOTE_HALF_LIFE_DAYS = 90;

const DAY_MS = 86_400_000;

/** A CJK ideograph, kana or Hangul syllable. Same ranges as memory-index.ts. */
const CJK_CHAR = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;
/** A CJK run, or a letter and digit run with no CJK character. Same pattern as memory-index.ts. */
const TOKEN_RUN = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+|(?:(?![\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF])[\p{L}\p{N}])+/gu;

export type MemoryRankScope = 'project' | 'team' | 'global';
/** Notes and the notepad are working entries: their order score falls with age. Wiki pages never lose score with age. */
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
  /** Answer for this date, YYYY-MM-DD: the entries in force on it. Without it, the answer is for `today`. */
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
  /** Order score from 0 to 1, after age. It orders the hits; the word share decides which entries are returned. */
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

/**
 * Three-character substrings of a word, each once, in order of appearance: the trigram table of fts-store.mjs. CJK
 * tokens and tokens shorter than three characters have none.
 */
function gramsOf(token: string): string[] {
  if (CJK_CHAR.test(token)) return [];
  const chars = Array.from(token);
  const grams = new Set<string>();
  for (let i = 0; i + 3 <= chars.length; i++) grams.add(chars.slice(i, i + 3).join(''));
  return [...grams];
}

/** A query term with its trigrams. */
interface QueryTerm {
  text: string;
  grams: string[];
}

/**
 * Query terms: the unique search tokens. A single non-CJK character is not a term: in most languages it is a
 * preposition or an article, and it finds only noise.
 */
function queryTermsOf(text: string): QueryTerm[] {
  const texts = [...new Set(searchTokens(text))].filter(term => CJK_CHAR.test(term) || Array.from(term).length > 1);
  return texts.map(term => ({ text: term, grams: gramsOf(term) }));
}

/** The folded words of one field, all of its texts together, with the field weight. */
interface Field {
  weight: number;
  words: Set<string>;
}

/** One query term found in an entry: the best field value, and whether a word matched exactly. */
interface TermMatch {
  term: string;
  value: number;
  exact: boolean;
}

/** Trigrams of a word as a set, memoized for one query: the same words repeat across entries. */
function gramSetOf(word: string, cache: Map<string, Set<string>>): Set<string> {
  let grams = cache.get(word);
  if (grams === undefined) {
    grams = new Set(gramsOf(word));
    cache.set(word, grams);
  }
  return grams;
}

/**
 * A fragment match is one word that starts with the term's first trigram and shares enough of the term's trigrams.
 * Each word is compared alone, never with the other words of its field. The anchor at the start keeps an inner
 * substring such as `the` in `other` from matching.
 */
function hasFragment(grams: readonly string[], words: ReadonlySet<string>, cache: Map<string, Set<string>>): boolean {
  const first = grams[0];
  if (first === undefined) return false;
  const need = Math.max(Math.min(2, grams.length), FRAGMENT_MIN_SHARE * grams.length);
  for (const word of words) {
    if (!word.startsWith(first)) continue;
    const own = gramSetOf(word, cache);
    let shared = 0;
    for (const gram of grams) if (own.has(gram)) shared++;
    if (shared >= need) return true;
  }
  return false;
}

/** The best match of a term in the fields of an entry, or null when no field matches it. */
function matchTerm(term: QueryTerm, fields: readonly Field[], cache: Map<string, Set<string>>): TermMatch | null {
  let best: TermMatch | null = null;
  for (const field of fields) {
    let found: TermMatch | null = null;
    if (field.words.has(term.text)) {
      found = { term: term.text, value: field.weight, exact: true };
    } else if (term.grams.length > 0 && hasFragment(term.grams, field.words, cache)) {
      found = { term: term.text, value: field.weight * FRAGMENT_FACTOR, exact: false };
    }
    if (found !== null && (best === null || found.value > best.value)) best = found;
  }
  return best;
}

function wordsOf(texts: readonly string[]): Set<string> {
  const words = new Set<string>();
  for (const text of texts) {
    for (const token of searchTokens(text)) words.add(token);
  }
  return words;
}

/**
 * The fields of an entry, and its dedupe key: its body words, or its id when the body is empty. An empty body is never
 * a duplicate of another entry.
 */
function fieldsOf(candidate: MemoryRankCandidate): { fields: Field[]; key: string } {
  const body = searchTokens(candidate.body);
  return {
    fields: [
      { weight: TITLE_WEIGHT, words: wordsOf([candidate.title]) },
      { weight: ALIAS_WEIGHT, words: wordsOf(candidate.aliases) },
      { weight: TAG_WEIGHT, words: wordsOf(candidate.tags) },
      { weight: BODY_WEIGHT, words: new Set(body) },
    ],
    key: body.length === 0 ? `id:${candidate.id}` : `body:${body.join(' ')}`,
  };
}

/**
 * An entry is in force on a date when it has started, has not ended and has not been replaced by then. The date is
 * the query's `asOf`, or today. A withdrawn entry is never in force.
 */
function inForce(candidate: MemoryRankCandidate, at: string): boolean {
  if (candidate.withdrawn) return false;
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

/** The wiki copy of a shared text wins over the Claude Code copy, within the same group. */
function preference(hit: MemoryRankHit): number {
  return hit.candidate.kind === 'wiki' ? 0 : 1;
}

/**
 * Which copy of a shared text is kept: the group decides first, so the current project's copy beats a copy from
 * another project; then the wiki copy; then the usual order.
 */
function copyOrder(a: MemoryRankHit, b: MemoryRankHit): number {
  return (
    GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || preference(a) - preference(b) || compareHits(a, b)
  );
}

/** An entry in force, with its group, dedupe key and the matched query terms. */
interface Row {
  candidate: MemoryRankCandidate;
  group: MemoryRankGroup;
  key: string;
  matches: TermMatch[];
}

/**
 * Ranks the candidates for a query. Returns the hits in group order, then by score, meaning and id. Returns nothing
 * for a query with no words.
 *
 * Which entries are returned is decided by the word share: the weight of the query terms an entry matches, divided by
 * the weight of all query terms that some entry in force has. A term weighs `(entries + 1) / entries that have it`,
 * so a word found in few entries outweighs a word found in many, and a term no entry in force has adds nothing. The
 * field weights and the age only order the hits. A replaced entry is returned only for a date before its replacement.
 */
export function rankMemory(query: MemoryRankQuery, candidates: readonly MemoryRankCandidate[]): MemoryRankHit[] {
  const terms = queryTermsOf(query.text);
  if (terms.length === 0) return [];
  const at = query.asOf ?? query.today;
  const cache = new Map<string, Set<string>>();

  const rows: Row[] = [];
  for (const candidate of candidates) {
    if (!inForce(candidate, at)) continue;
    const { fields, key } = fieldsOf(candidate);
    const matches: TermMatch[] = [];
    for (const term of terms) {
      const match = matchTerm(term, fields, cache);
      if (match !== null) matches.push(match);
    }
    rows.push({ candidate, group: groupOf(candidate, query.project), key, matches });
  }

  const docs = new Map<string, number>();
  for (const row of rows) {
    for (const match of row.matches) docs.set(match.term, (docs.get(match.term) ?? 0) + 1);
  }
  const weights = new Map<string, number>();
  let total = 0;
  for (const [term, count] of docs) {
    const weight = (rows.length + 1) / count;
    weights.set(term, weight);
    total += weight;
  }
  if (total === 0) return [];

  const pairs: Array<{ hit: MemoryRankHit; key: string }> = [];
  for (const row of rows) {
    let matched = 0;
    let ordered = 0;
    const words: string[] = [];
    const fragments: string[] = [];
    for (const match of row.matches) {
      const weight = weights.get(match.term) ?? 0;
      matched += weight;
      ordered += weight * match.value;
      (match.exact ? words : fragments).push(match.term);
    }
    if (matched === 0) continue;
    const minShare = row.group === 'other' ? OTHER_PROJECT_WORD_SHARE_MIN : WORD_SHARE_MIN;
    // Written as a negated comparison so that a NaN share is rejected.
    if (!(matched / total >= minShare)) continue;
    pairs.push({
      key: row.key,
      hit: {
        candidate: row.candidate,
        group: row.group,
        score: (ordered / (TITLE_WEIGHT * total)) * ageFactor(row.candidate, at),
        reason: { words, fragments, meaning: row.candidate.meaning ?? null },
      },
    });
  }

  pairs.sort((a, b) => copyOrder(a.hit, b.hit));
  const seen = new Set<string>();
  const unique: MemoryRankHit[] = [];
  for (const { hit, key } of pairs) {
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
