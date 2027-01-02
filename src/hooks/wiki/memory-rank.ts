/**
 * Ranks memory candidates for one search: which entries are in force, which query words each entry matches (exact
 * words and trigram fragments), which group it belongs to, and which duplicates to drop. The module is pure: it reads
 * no disk or database, calls no network and no model. The caller loads the candidates and renders the hits. The one
 * environment read is the memory switch (OMC_MEMORY), which the caller may pass in as `memory`.
 */

import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';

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
 * A query word found exactly in a title, alias or tag admits its entry on its own when it weighs at least this much (see
 * wordWeight): a word in at most the square root of N + 1 of the entries that set the weights. Starting value; the
 * measurement sets it.
 */
const HEAD_WORD_MIN_WEIGHT = 1.5;
/**
 * Share of the query's word weight that an entry must match to be returned, unless a title, alias or tag word admits it
 * (see rankMemory). Starting value; the measurement sets it.
 */
const WORD_SHARE_MIN = 0.5;
/** The same share for an entry from another project. Starting value; the measurement sets it. */
const OTHER_PROJECT_WORD_SHARE_MIN = 0.75;
/** Most hits from other projects in one answer. Starting value; the measurement sets it. */
const OTHER_PROJECT_LIMIT = 2;
/**
 * A CJK text that the query does not hold whole also needs its matched characters to be more than one part in this many
 * of the query's words.
 */
const CJK_QUERY_PARTS = 6;
/** Age in days at which the order score of a working note halves. Starting value; the measurement sets it. */
const NOTE_HALF_LIFE_DAYS = 90;

const DAY_MS = 86_400_000;

/** A `type:<value>` tag names the subtype of an entry. It filters the search; its words are not words of the entry. */
const TYPE_TAG = /^type:/i;

/**
 * The tags whose words count for a search: every tag but the `type:` ones. The index and the ranking both read words through it.
 */
export function searchedTagsOf(tags: readonly string[]): string[] {
  return tags.filter(tag => !TYPE_TAG.test(tag));
}

/** A CJK ideograph, kana or Hangul syllable. Same ranges as memory-index.ts. */
const CJK_CHAR = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/u;
/** A CJK run, or a run of letters, marks and digits with no CJK character. Same pattern as memory-index.ts. */
const TOKEN_RUN = /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]+|(?:(?![\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF])[\p{L}\p{M}\p{N}])+/gu;
/** A word of a run with no CJK character: a letter or digit, then letters, marks and digits. Same pattern as memory-index.ts. */
const WORD_TOKEN = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;
/**
 * A Latin, Greek, Cyrillic, Arabic or Hebrew letter with the combining marks after it: fold removes the marks, the
 * diacritics (Arabic hamza and madda included).
 */
const DIACRITICS = /([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Hebrew}])\p{M}+/gu;
/**
 * A one-character query term that is kept: a letter outside Latin, Greek and Cyrillic (Hindi, Thai and Tamil letters, CJK
 * characters). A one-letter Latin, Greek or Cyrillic word is a preposition or an article, and it finds only noise.
 */
const KEPT_SINGLE_CHAR = /^(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{L}$/u;
/** A run that opens with hiragana is a particle, a copula or a polite phrase, not a word of the topic (see cjkWordsOf). */
const HIRAGANA_LEAD = /^[\u3040-\u309F]/u;
/** A katakana letter or the long vowel mark. */
const KATAKANA = /[\u30A1-\u30FA\u30FC-\u30FF]/u;
/** Two katakana are often a part of a longer loanword (see holdsWord). */
const KATAKANA_PAIR = /^[\u30A1-\u30FA\u30FC-\u30FF]{2}$/u;
/** The hiragana in front of a Japanese run: a particle, a copula or a question word, not a word of the topic (see queryTextOf). */
const LEADING_KANA = /(?<![\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF])[\u3040-\u309F]+(?=[\u30A0-\u30FF\u4E00-\u9FFF])/gu;
/** A Korean word of two or more syllables that ends in a polite verb ending: its stem is the topic (see queryTextOf). */
const POLITE_ENDING = /([\uAC00-\uD7AF]{2,})(?:합니까|합니다|습니까|습니다|입니까|입니다|이에요|예요|세요|해요)(?![\uAC00-\uD7AF])/gu;
/** A Korean run that ends in a polite form of 니다, 니까 or 세요 is not a word (see cjkWordsOf). */
const POLITE_TAIL = /(?:니다|니까|세요)$/u;

export type MemoryRankScope = 'project' | 'team' | 'global';
/** Notes and the notepad are working entries: their order score falls with age. Wiki pages never lose score with age. */
export type MemoryRankKind = 'wiki' | 'claude' | 'directive' | 'note' | 'notepad' | 'session';
export type MemoryRankGroup = 'project' | 'team' | 'global' | 'other' | 'session';

/** Result order of the groups: current project, team, global library, other projects, session evidence. */
const GROUP_ORDER: readonly MemoryRankGroup[] = ['project', 'team', 'global', 'other', 'session'];
/** The groups whose entries set the word weights. Another project's entries and the session evidence never do. */
const WEIGHING_GROUPS: readonly MemoryRankGroup[] = ['project', 'team', 'global'];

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
  /** Identifier of the current project, or null when the query has none: every project entry then ranks as another project's. */
  project: string | null;
  /** Today's date, YYYY-MM-DD. Passed in so the module stays pure. */
  today: string;
  /** Answer for this date, YYYY-MM-DD: the entries in force on it. Without it, the answer is for `today`. */
  asOf?: string;
  /**
   * OMC_MEMORY=1: the ranking reads question words, kana openings, Korean polite endings and title acronyms as rankMemory describes.
   * Without it the ranking is as before. Default: the switch of the process environment.
   */
  memory?: boolean;
  /**
   * Similarity from which an entry is a hit on its own, without a word match. Without it a vector never admits an entry. The
   * caller passes it only for a model with a calibrated threshold.
   */
  meaningMin?: number;
  /**
   * Counts of the whole index for the search filter (see MemoryRankCorpus). The word weights read these, and each word's count
   * is the larger of its count here and its count among the candidates (see rankWith). Without it the candidates are counted, as before.
   */
  corpus?: MemoryRankCorpus;
}

/** The counts of an index that the word weights read (see wordWeight). */
export interface MemoryRankCorpus {
  /** Entries that the search filter admits in the index. */
  entries: number;
  /**
   * Entries of the index that hold each query word exactly, by the word's text (see queryWordsOf). A word missing here is held by
   * no entry exactly; the ranking still counts it among the candidates, where a trigram fragment can hold it (see rankWith).
   */
  words: ReadonlyMap<string, number>;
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
  /** Admitted by the query words (see rankMemory), not by the similarity alone. Such a hit comes first in its group. */
  byWords: boolean;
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
      tokens.push(...(fold(run).match(WORD_TOKEN) ?? []));
    }
  }
  return tokens;
}

/** Same folding as `foldText` in memory-index.ts: lowercase, no diacritics, `ł` as `l`. */
function fold(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(DIACRITICS, '$1').replace(/ł/g, 'l');
}

// Words that say nothing about the topic; they never count as a match. Only question words, pronouns, articles, prepositions and
// auxiliaries belong here. They are compared folded, so a word typed without its diacritics is found too. Japanese and Chinese have
// no spaces between words, so they have no words here.
const STOP_WORDS = new Set(
  [
    'jak', 'kiedy', 'czy', 'dla', 'nie', 'tak', 'się', 'ale', 'the', 'and', 'for', 'was', 'what', 'when',
    'how', 'that', 'this', 'with', 'from', 'why', 'did', 'are', 'have', 'has', 'you', 'our', 'we', 'use', 'used',
    // The words of a question about the past (PAST_QUESTION in gate.ts): they say nothing about the topic.
    'last', 'time', 'remember', 'decided', 'ostatnio', 'wcześniej', 'pamiętasz', 'ustaliliśmy', 'wybraliśmy', 'dlaczego',
    // The words of a question that the ranker would count against an entry, so they are dropped before the search (see topicQueryOf).
    'jaki', 'jaka', 'jakie', 'jest', 'na', 'robimy', 'which', 'do',
    // German
    'wann', 'wie', 'warum', 'welche', 'welcher', 'welches', 'wir', 'ist', 'sind', 'haben', 'für', 'und', 'der', 'die', 'das',
    // Spanish and Portuguese
    'qué', 'cuál', 'cuándo', 'cómo', 'dónde', 'es', 'el', 'la', 'los', 'las', 'una', 'por', 'para', 'está', 'quando', 'qual', 'onde',
    // French
    'quand', 'quel', 'quelle', 'quels', 'quelles', 'pourquoi', 'est', 'le', 'les', 'des', 'une', 'nous', 'pour',
    // Turkish
    'ne', 'zaman', 'nasıl', 'nerede', 'hangi', 'neden', 'için', 'bir',
    // Russian
    'как', 'когда', 'что', 'какой', 'какая', 'какие', 'где', 'почему', 'это', 'для', 'мы', 'нас',
    // Arabic
    'ما', 'متى', 'كيف', 'هل', 'أين', 'لماذا', 'في', 'من', 'على',
    // Hindi
    'क्या', 'कब', 'कैसे', 'कहाँ', 'हम', 'है', 'का', 'की', 'के', 'में',
    // Korean
    '언제', '어떻게', '무엇', '왜', '어디',
  ].map(fold),
);

/** Stop words of a question that count only under OMC_MEMORY=1: without the switch these words are topic words, as before. */
const MEMORY_STOP_WORDS = new Set(['can', 'it', 'is', 'in', 'on', 'to', 'of', 'a', 'an', 'be', 'me', 'my']);

/**
 * A stop word of a question: it says nothing about the topic, so it never counts as a word of a title or of an entry. `memory`
 * is the memory switch; without it only the words of STOP_WORDS are stop words.
 */
export function isStopWord(word: string, memory: boolean = memorySwitch('memory')): boolean {
  const folded = fold(word);
  return STOP_WORDS.has(folded) || (memory && MEMORY_STOP_WORDS.has(folded));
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
 * Whether a token is a query term: a token of two or more characters, or a one-character token that KEPT_SINGLE_CHAR keeps.
 */
function isQueryTerm(token: string): boolean {
  return Array.from(token).length > 1 || KEPT_SINGLE_CHAR.test(token);
}

/**
 * A two-character CJK token: the bigram of a CJK run, which repeats the characters of the run (see searchTokens).
 */
function isCjkBigram(token: string): boolean {
  return Array.from(token).length > 1 && CJK_CHAR.test(token);
}

/**
 * The query as the ranking reads it: with the memory switch, the hiragana in front of a Japanese run and the polite ending of a Korean
 * word are not words of the topic, so they are dropped before the terms and the CJK words of the query are taken. The whole title
 * of an entry is matched on the text as written (see titleHeldWhole), and the hits of the text as written are kept whatever is
 * dropped here (see rankMemory).
 */
function queryTextOf(text: string, memory: boolean): string {
  return memory ? text.replace(LEADING_KANA, '').replace(POLITE_ENDING, '$1') : text;
}

/**
 * Query terms: the unique search tokens. A one-character token is a term only when KEPT_SINGLE_CHAR keeps it.
 */
function queryTermsOf(text: string): QueryTerm[] {
  const texts = [...new Set(searchTokens(text))].filter(isQueryTerm);
  return texts.map(term => ({ text: term, grams: gramsOf(term) }));
}

/**
 * Every word a ranking of the question may weigh: the words of the question as written and of the question the memory switch
 * reads (see queryTextOf). The index counts these words, so each word a ranking weighs has a count in MemoryRankCorpus.
 */
export function queryWordsOf(text: string): string[] {
  return [...new Set([...queryTermsOf(text), ...queryTermsOf(queryTextOf(text, true))].map(term => term.text))];
}

/**
 * A term that may admit an entry. A single kana, syllable or ideograph is a word part too common to admit an entry on
 * its own: it adds to the total of the query, never to an entry's share. It does not count against an entry that holds the
 * whole word it is from (see heldCharsOf).
 */
function admits(term: string): boolean {
  return Array.from(term).length > 1 || !CJK_CHAR.test(term);
}

/**
 * The CJK words of a question as written, each once. A run of two or more characters that opens with hiragana is not a word, even
 * after queryTextOf has dropped that kana, and neither is a run that ends in 니다, 니까 or 세요: a polite phrase says nothing about
 * the topic. With the memory switch, the stem of a Korean run before its polite ending is a word (see queryTextOf).
 */
function cjkWordsOf(text: string, memory: boolean): string[] {
  const words = new Set<string>();
  for (const run of text.match(TOKEN_RUN) ?? []) {
    if (!CJK_CHAR.test(run) || HIRAGANA_LEAD.test(run)) continue;
    const stem = memory ? run.replace(POLITE_ENDING, '$1') : run;
    if (stem === run && POLITE_TAIL.test(run)) continue;
    if (stem.length > 1) words.add(stem);
  }
  return [...words];
}

/**
 * Whether a text holds a CJK word whole, as a substring (the match of query.ts). A word of two katakana must not be a part of a
 * longer katakana word, so that a piece of a loanword does not match it.
 */
function holdsWord(text: string, word: string): boolean {
  if (!KATAKANA_PAIR.test(word)) return text.includes(word);
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!KATAKANA.test(text.charAt(at - 1)) && !KATAKANA.test(text.charAt(at + word.length))) return true;
  }
  return false;
}

/** The characters of the CJK query words that an entry holds whole in its title, an alias, a tag or its body. */
function heldCharsOf(candidate: MemoryRankCandidate, words: readonly string[]): Set<string> {
  const chars = new Set<string>();
  if (words.length === 0) return chars;
  const texts = [candidate.title, ...candidate.aliases, ...searchedTagsOf(candidate.tags), candidate.body];
  for (const word of words) {
    if (texts.some(text => holdsWord(text, word))) for (const char of word) chars.add(char);
  }
  return chars;
}

/**
 * Weight of a query word: 1 + ln((N + 1) / n) / ln(N + 1), where n is the number of entries that have the word, and N is the
 * number of entries that set the weights, both counted as MemoryRankCorpus says (see rankWith). A word that
 * no entry has counts as one entry, so it weighs as the rarest word does. Every weight lies between 1 and 2. With no entry
 * to weigh against, N counts as one.
 */
function wordWeight(count: number, weighing: number): number {
  const pool = Math.max(weighing, 1);
  return 1 + Math.log((pool + 1) / Math.max(count, 1)) / Math.log(pool + 1);
}

/** The query terms, and how many they are without the CJK bigrams, which repeat the characters of a CJK run. */
interface QueryWords {
  texts: ReadonlySet<string>;
  count: number;
  /** The memory switch (see MemoryRankQuery.memory). */
  memory: boolean;
}

/**
 * The folded words of one field, all of its texts together, with the field weight. `headWords`: the exact words of its texts
 * that admit the entry (see headFieldOf).
 */
interface Field {
  weight: number;
  words: Set<string>;
  headWords: ReadonlySet<string>;
}

/**
 * One query term found in an entry: the best field value, whether a word matched exactly, and whether a title, alias or
 * tag word admits the entry.
 */
interface TermMatch {
  term: string;
  value: number;
  exact: boolean;
  head: boolean;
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
 * Trigrams a word must share with a term for a fragment match: half of the term's trigrams, and at least two of them, or all
 * of them when the term has fewer.
 */
function fragmentNeed(grams: readonly string[]): number {
  return Math.max(Math.min(2, grams.length), FRAGMENT_MIN_SHARE * grams.length);
}

/**
 * Whether a word of the entry can match the term through trigrams. Every trigram a word shares with the term is one of the
 * entry's trigrams, so an entry that has too few of them is skipped before any word is compared.
 */
function fragmentPossible(grams: readonly string[], entryGrams: ReadonlySet<string>): boolean {
  if (grams.length === 0) return false;
  let shared = 0;
  for (const gram of grams) if (entryGrams.has(gram)) shared++;
  return shared >= fragmentNeed(grams);
}

/**
 * A fragment match is one word that shares enough of the term's trigrams. Each word is compared alone, never with the
 * other words of its field. A term of one trigram must start the word, so that `the` does not match inside `other`; a
 * longer term matches anywhere in the word, so that a compound (Freigabefenster) and a word with an article in front
 * (Arabic al-) still match.
 */
function hasFragment(grams: readonly string[], words: ReadonlySet<string>, cache: Map<string, Set<string>>): boolean {
  const first = grams[0];
  if (first === undefined) return false;
  const need = fragmentNeed(grams);
  for (const word of words) {
    if (grams.length === 1 && !word.startsWith(first)) continue;
    const own = gramSetOf(word, cache);
    let shared = 0;
    for (const gram of grams) if (own.has(gram)) shared++;
    if (shared >= need) return true;
  }
  return false;
}

/**
 * The best match of a term in the fields of an entry, or null when no field matches it. `grams` are the trigrams of all the
 * words of the entry. Only an exact word of a title, alias or tag admits the entry, and only one that headFieldOf marks as
 * admitting.
 */
function matchTerm(
  term: QueryTerm,
  fields: readonly Field[],
  grams: ReadonlySet<string>,
  cache: Map<string, Set<string>>,
): TermMatch | null {
  const fragments = fragmentPossible(term.grams, grams);
  let best: { value: number; exact: boolean } | null = null;
  let head = false;
  for (const field of fields) {
    const exact = field.words.has(term.text);
    if (!exact && !(fragments && hasFragment(term.grams, field.words, cache))) continue;
    head = head || field.headWords.has(term.text);
    const value = field.weight * (exact ? 1 : FRAGMENT_FACTOR);
    if (best === null || value > best.value) best = { value, exact };
  }
  return best === null ? null : { term: term.text, value: best.value, exact: best.exact, head };
}

/**
 * Whether a text admits its entry, given how many of its countable words the query holds. A text without a CJK character
 * needs half, or more than half for three or more countable words. A CJK text admits its entry when the query holds all
 * of it, characters and bigrams, or when the query holds at least half of its characters and those are more than one
 * part in CJK_QUERY_PARTS of the query's words: a long question that names a few characters of a short title does not
 * admit it.
 */
function isHeadText(hits: number, countable: number, whole: boolean, cjk: boolean, queryCount: number): boolean {
  if (hits === 0) return false;
  if (!cjk) return countable >= 3 ? hits * 2 > countable : hits * 2 >= countable;
  return whole || (hits * 2 >= countable && hits * CJK_QUERY_PARTS > queryCount);
}

/**
 * A title, alias or tag field. Each of its texts is judged alone, so the aliases of one entry do not dilute each other.
 * A text of three or more words with no CJK character needs more than half of its words to be query words: in a longer
 * title, half of the words can be common words alone, so a question that shares only those would admit the entry. Other
 * texts are judged by isHeadText. A word that no query term can be (see isQueryTerm) is left out of the count, and so is a CJK
 * bigram: it repeats two characters of its run, so a CJK text is judged by its characters. With the memory switch, a stop word of
 * a question is left out too unless the query holds it or it is an acronym.
 */
function headFieldOf(weight: number, texts: readonly string[], query: QueryWords): Field {
  const words = new Set<string>();
  const headWords = new Set<string>();
  for (const text of texts) {
    const own = new Set(searchTokens(text));
    const acronyms = acronymsOf(text);
    let hits = 0;
    let countable = 0;
    let whole = true;
    for (const word of own) {
      words.add(word);
      if (!isQueryTerm(word)) continue;
      const found = query.texts.has(word);
      // A question word of the title counts only when the question holds it too, and an acronym always counts (see isStopWord).
      const questionWord = query.memory && isStopWord(word, true) && !acronyms.has(word);
      if (questionWord && !found) continue;
      whole = whole && found;
      if (isCjkBigram(word)) continue;
      countable++;
      if (found) hits++;
    }
    if (isHeadText(hits, countable, whole, CJK_CHAR.test(text), query.count)) {
      for (const word of own) {
        const questionWord = query.memory && isStopWord(word, true) && !acronyms.has(word);
        if (query.texts.has(word) && !questionWord) headWords.add(word);
      }
    }
  }
  return { weight, words, headWords };
}

/** The head words of the body: none, a body word never admits an entry on its own. */
const NO_HEAD_WORDS: ReadonlySet<string> = new Set<string>();

/** A word in capitals of two or more letters as a word of its own in a text: an acronym or a name (NA, CAN). */
const ACRONYM_IN_TEXT = /(?<![\p{L}\p{N}])\p{Lu}{2,}(?![\p{L}\p{N}])/gu;

/** The folded acronyms of a text (see ACRONYM_IN_TEXT). */
function acronymsOf(text: string): Set<string> {
  return new Set((text.match(ACRONYM_IN_TEXT) ?? []).map(fold));
}

/**
 * Whether the query as written holds an exact CJK title or alias of the entry whole. It is checked before the query is read (see
 * queryTextOf), so a title is matched whole whatever the words of the question make of it. A single character is no title. A note's
 * title is its category, so a note is matched by its aliases only. fold leaves Hangul decomposed into jamo, which CJK_CHAR does not
 * cover, so both sides are composed (NFC) before they are compared.
 */
function titleHeldWhole(candidate: MemoryRankCandidate, text: string): boolean {
  const held = fold(text).normalize('NFC');
  const titles = candidate.kind === 'note' ? candidate.aliases : [candidate.title, ...candidate.aliases];
  return titles.some(title => {
    const word = fold(title).normalize('NFC');
    return CJK_CHAR.test(word) && Array.from(word).length > 1 && held.includes(word);
  });
}

/**
 * The fields of an entry, its dedupe key, and the trigrams of all its words, collected once for the entry. The key is the
 * body words of a Claude Code note or a wiki page, so that a note and a page with the same text share it. It is null for
 * any other kind and for an empty body.
 */
function fieldsOf(
  candidate: MemoryRankCandidate,
  query: QueryWords,
  cache: Map<string, Set<string>>,
): { fields: Field[]; key: string | null; grams: Set<string> } {
  const body = searchTokens(candidate.body);
  const fields: Field[] = [
    headFieldOf(TITLE_WEIGHT, [candidate.title], query),
    headFieldOf(ALIAS_WEIGHT, candidate.aliases, query),
    headFieldOf(TAG_WEIGHT, searchedTagsOf(candidate.tags), query),
    { weight: BODY_WEIGHT, words: new Set(body), headWords: NO_HEAD_WORDS },
  ];
  const grams = new Set<string>();
  for (const field of fields) {
    for (const word of field.words) for (const gram of gramSetOf(word, cache)) grams.add(gram);
  }
  const shared = candidate.kind === 'claude' || candidate.kind === 'wiki';
  const key = shared && body.length > 0 ? body.join(' ') : null;
  return { fields, key, grams };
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

function groupOf(candidate: MemoryRankCandidate, project: string | null): MemoryRankGroup {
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
    Number(b.byWords) - Number(a.byWords) ||
    b.score - a.score ||
    (b.reason.meaning ?? -1) - (a.reason.meaning ?? -1) ||
    compareText(a.candidate.id, b.candidate.id)
  );
}

/** An entry in force, with its group, dedupe key and the matched query terms. */
interface Row {
  candidate: MemoryRankCandidate;
  group: MemoryRankGroup;
  key: string | null;
  matches: TermMatch[];
}

/** The hits of a question as written, by candidate: whether their words admitted them (see rankMemory). */
type AsWritten = ReadonlyMap<MemoryRankCandidate, boolean>;
const NO_AS_WRITTEN: AsWritten = new Map<MemoryRankCandidate, boolean>();

/** Whether the similarity admits an entry on its own: a meaningMin is given and the entry's similarity reaches it. */
function meaningAdmits(candidate: MemoryRankCandidate, meaningMin: number | undefined): boolean {
  return meaningMin !== undefined && candidate.meaning !== undefined && candidate.meaning >= meaningMin;
}

/**
 * Ranks the candidates for a query. Returns the hits in group order, then hits admitted by the words before hits admitted
 * by the similarity alone, then by score, meaning and id. Returns nothing for a query with no words.
 *
 * Which entries are returned is decided by the word share: the weight of the query terms an entry matches, divided by
 * the weight of all query terms, including those no entry has. A term weighs by wordWeight, counting only the entries of
 * the current project, team and library, or, when the query gives its corpus, the whole index with each word counted at least as
 * often among those entries (see MemoryRankCorpus). An entry
 * that no query word matches and that only its similarity admits does not count, so neither another project's entries nor such
 * an entry change it. A term none of them has weighs as the rarest. An entry is also returned when an exact title, alias or tag word of it weighs at least
 * HEAD_WORD_MIN_WEIGHT, and its exact words make up enough of that text (see headFieldOf). With the memory switch, so is an entry
 * whose CJK title or alias the query holds whole (see titleHeldWhole). An entry with no word match is
 * returned when its similarity reaches `meaningMin`, and it is then ordered by that similarity. The field weights and the age
 * only order the hits. A replaced entry is returned only for a date before its replacement. The single characters of a CJK query
 * word do not count against an entry that holds the whole word: its bigrams already stand for it.
 *
 * A Claude Code note is not returned when a returned wiki page has the same text. Two wiki pages with the same text, or two
 * notes, are both returned.
 *
 * With the memory switch, a question that drops a kana or a polite ending (see queryTextOf) still returns every hit of the question as
 * written: the limit and the copy rule never cut those. Their score and order come from the stripped question, which only adds other hits.
 */
export function rankMemory(query: MemoryRankQuery, candidates: readonly MemoryRankCandidate[]): MemoryRankHit[] {
  const memory = query.memory ?? memorySwitch('memory');
  // The question as written is ranked again only when the memory switch changes it.
  const asWritten: AsWritten = memory && queryTextOf(query.text, true) !== query.text
    ? new Map(rankWith(query, candidates, false, NO_AS_WRITTEN).map(hit => [hit.candidate, hit.byWords] as [MemoryRankCandidate, boolean]))
    : NO_AS_WRITTEN;
  return rankWith(query, candidates, memory, asWritten);
}

/**
 * The entries of the rows that set the word weights, and how many of them hold each word: the current project, team and library
 * entries, without those that only their similarity admits (see rankWith). They are the word counts without a corpus, and with one
 * they are merged into it (see withPooledCounts).
 */
function candidateCountsOf(rows: readonly Row[], meaningMin: number | undefined): MemoryRankCorpus {
  const words = new Map<string, number>();
  let entries = 0;
  for (const row of rows) {
    if (!WEIGHING_GROUPS.includes(row.group)) continue;
    if (row.matches.length === 0 && meaningAdmits(row.candidate, meaningMin)) continue;
    entries++;
    for (const match of row.matches) words.set(match.term, (words.get(match.term) ?? 0) + 1);
  }
  return { entries, words };
}

/**
 * The counts of the whole index, with each word counted at least as often as among the candidates. The entries stay those of the
 * index. A word that a candidate holds only through a trigram fragment can be held by no entry of the index exactly, so the index
 * alone would weigh it as an absent word.
 */
function withPooledCounts(corpus: MemoryRankCorpus, pooled: MemoryRankCorpus): MemoryRankCorpus {
  const words = new Map(corpus.words);
  for (const [word, n] of pooled.words) words.set(word, Math.max(words.get(word) ?? 0, n));
  return { entries: corpus.entries, words };
}

/** The ranking of rankMemory, for a memory switch given and the hits of the question as written (see rankMemory). */
function rankWith(
  query: MemoryRankQuery,
  candidates: readonly MemoryRankCandidate[],
  memory: boolean,
  asWritten: AsWritten,
): MemoryRankHit[] {
  const text = queryTextOf(query.text, memory);
  const terms = queryTermsOf(text);
  if (terms.length === 0) return [];
  const at = query.asOf ?? query.today;
  const cache = new Map<string, Set<string>>();

  const asked: QueryWords = {
    texts: new Set(terms.map(term => term.text)),
    count: terms.filter(term => !isCjkBigram(term.text)).length,
    memory,
  };
  const rows: Row[] = [];
  for (const candidate of candidates) {
    if (!inForce(candidate, at)) continue;
    const { fields, key, grams } = fieldsOf(candidate, asked, cache);
    const matches: TermMatch[] = [];
    for (const term of terms) {
      const match = matchTerm(term, fields, grams, cache);
      if (match !== null) matches.push(match);
    }
    rows.push({ candidate, group: groupOf(candidate, query.project), key, matches });
  }

  const pooled = candidateCountsOf(rows, query.meaningMin);
  const counted = query.corpus ? withPooledCounts(query.corpus, pooled) : pooled;
  const weights = new Map<string, number>();
  let total = 0;
  for (const term of terms) {
    const weight = wordWeight(counted.words.get(term.text) ?? 0, counted.entries);
    weights.set(term.text, weight);
    total += weight;
  }

  const cjkWords = cjkWordsOf(query.text, memory);
  const pairs: Array<{ hit: MemoryRankHit; key: string | null }> = [];
  for (const row of rows) {
    let matched = 0;
    let ordered = 0;
    // With the memory switch, a whole CJK title of the entry as written admits it (see titleHeldWhole).
    let head = memory && titleHeldWhole(row.candidate, query.text);
    const words: string[] = [];
    const fragments: string[] = [];
    for (const match of row.matches) {
      const weight = weights.get(match.term) ?? 0;
      if (admits(match.term)) {
        matched += weight;
        if (match.head && weight >= HEAD_WORD_MIN_WEIGHT) head = true;
      }
      ordered += weight * match.value;
      (match.exact ? words : fragments).push(match.term);
    }
    let counted = total;
    for (const char of heldCharsOf(row.candidate, cjkWords)) counted -= weights.get(char) ?? 0;
    const share = matched / counted;
    const wordAdmitted = asWritten.get(row.candidate) === true
      || (row.group === 'other' ? share >= OTHER_PROJECT_WORD_SHARE_MIN : head || share >= WORD_SHARE_MIN);
    const meaningAdmitted = meaningAdmits(row.candidate, query.meaningMin);
    if (!wordAdmitted && !meaningAdmitted) continue;
    const base = wordAdmitted ? ordered / (TITLE_WEIGHT * total) : (row.candidate.meaning ?? 0);
    pairs.push({
      key: row.key,
      hit: {
        candidate: row.candidate,
        group: row.group,
        byWords: wordAdmitted,
        score: base * ageFactor(row.candidate, at),
        reason: { words, fragments, meaning: row.candidate.meaning ?? null },
      },
    });
  }

  pairs.sort((a, b) => compareHits(a.hit, b.hit));
  // The hits of the question as written come first against the limit and are never taken for a copy (see rankMemory).
  const kept: Array<{ hit: MemoryRankHit; key: string | null }> = [];
  let otherCount = pairs.filter(({ hit }) => hit.group === 'other' && asWritten.has(hit.candidate)).length;
  for (const pair of pairs) {
    if (pair.hit.group === 'other' && !asWritten.has(pair.hit.candidate)) {
      if (otherCount >= OTHER_PROJECT_LIMIT) continue;
      otherCount++;
    }
    kept.push(pair);
  }
  // The wiki page is the copy kept of a text that a returned wiki page and a Claude Code note share.
  const wikiKeys = new Set<string>();
  for (const { hit, key } of kept) if (hit.candidate.kind === 'wiki' && key !== null) wikiKeys.add(key);
  return kept
    .filter(({ hit, key }) =>
      asWritten.has(hit.candidate) || !(hit.candidate.kind === 'claude' && key !== null && wikiKeys.has(key)))
    .map(({ hit }) => hit);
}
