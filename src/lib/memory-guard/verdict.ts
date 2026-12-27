/**
 * Write guard verdicts (OMC_MEMORY_GUARD=1).
 *
 * A verdict compares the text of a new memory write with the stored memory
 * candidates. It is lexical: no model is called, so paraphrases with no shared
 * words are not found. The rules follow the conflict rules of loom
 * (Apache-2.0, docs/features/memory/conflicts-and-refusal.md); the code is OMC's own.
 */

export type WriteKind = 'wiki' | 'note' | 'directive' | 'notepad';

/** clear: nothing similar; merge: same wiki title, the write appends; refines: the new text contains all of the old; duplicate: nothing new; conflict: same subject with a different value; rejected: blacklisted. */
export type WriteVerdict = 'clear' | 'duplicate' | 'merge' | 'refines' | 'conflict' | 'rejected';

export interface WriteInput {
  kind: WriteKind;
  title: string;
  text: string;
  tags: string[];
  category?: string | null;
  /** Aliases and sources of a wiki page: checked by the blacklist, not compared by the verdict. */
  aliases?: string[];
  sources?: string[];
}

/** A stored memory item the new write is compared with. `id` is the public id: wiki:<slug>, note:<timestamp>, directive:<timestamp>. */
export interface WriteCandidate {
  id: string;
  kind: WriteKind;
  title: string;
  text: string;
  tags: string[];
  category: string | null;
}

export interface WriteJudgement {
  verdict: WriteVerdict;
  /** Ids of the candidates behind the verdict; empty for clear. */
  with: string[];
}

/** Candidates compared with a write, at most this many, best overlap first. */
export const CANDIDATE_LIMIT = 5;
/** Share of the new words that must already be in one candidate for a duplicate. */
const DUPLICATE_COVERAGE = 0.9;
/** Similarity of the words that are not numbers, needed for a conflict. */
const CONFLICT_SIMILARITY = 0.6;
/** Words whose change alters the meaning even when the rest of the sentence is the same. */
const VALUE_WORDS = new Set(['on', 'off', 'true', 'false', 'tak', 'nie', 'not', 'never', 'nigdy', 'no']);

/** The distinct words of a text: letters, digits, underscores, dots, slashes and dashes, lowercased. Paths and versions stay whole. */
export function guardTokens(text: string): Set<string> {
  const words = text
    .normalize('NFC')
    .toLowerCase()
    // A negated contraction (don't, isn't, can't) reads as the word not, a value word.
    .replace(/n['\u2019]t\b/g, ' not')
    .split(/[^\p{L}\p{N}_./\\-]+/u)
    .map(word => word.replace(/^[._\/\\-]+|[._\/\\-]+$/g, ''))
    .filter(word => word.length > 0);
  return new Set(words);
}

/** A word that carries a value: a number, a version, a path, a boolean or a negation. */
function isValueToken(token: string): boolean {
  return /\d/.test(token) || token.includes('/') || token.includes('\\') || VALUE_WORDS.has(token);
}

function withoutNumbers(tokens: Set<string>): Set<string> {
  return new Set([...tokens].filter(token => !/\d/.test(token)));
}

function difference(a: Set<string>, b: Set<string>): Set<string> {
  return new Set([...a].filter(token => !b.has(token)));
}

/** Jaccard index of two sets; 0 when both are empty. */
function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}

/** The verdict for one pair of word sets, or null when the two texts do not relate. */
function compareTokens(newTokens: Set<string>, oldTokens: Set<string>): WriteVerdict | null {
  const newOnly = difference(newTokens, oldTokens);
  const oldOnly = difference(oldTokens, newTokens);
  if (newOnly.size === 0 && oldOnly.size === 0) return 'duplicate';

  const differing = [...newOnly, ...oldOnly];
  const similar = similarity(withoutNumbers(newTokens), withoutNumbers(oldTokens)) >= CONFLICT_SIMILARITY;
  if (similar && differing.some(isValueToken)) return 'conflict';
  if (oldOnly.size === 0) return 'refines';
  if (newOnly.size === 0) return 'duplicate';
  if (similar) return 'conflict';

  const shared = newTokens.size - newOnly.size;
  if (shared / newTokens.size >= DUPLICATE_COVERAGE && ![...newOnly].some(isValueToken)) return 'duplicate';
  return null;
}

/**
 * The candidates that may relate to a write: they share a tag or the category,
 * and at least one word with the write. A write with neither tags nor a category
 * (notepad) has no tag or category to share, so only the shared words count.
 * A directive is always a candidate: it carries no tags or category to share. Best overlap first, at most CANDIDATE_LIMIT.
 */
export function selectCandidates(input: WriteInput, candidates: WriteCandidate[]): WriteCandidate[] {
  const inputTokens = guardTokens(`${input.title} ${input.text}`);
  const inputTags = new Set(input.tags.map(tag => tag.toLowerCase()));
  const untagged = input.tags.length === 0 && input.category == null;
  return candidates
    .filter(candidate => untagged
      || candidate.kind === 'directive'
      || candidate.tags.some(tag => inputTags.has(tag.toLowerCase()))
      || (input.category != null && candidate.category === input.category))
    .map(candidate => ({
      candidate,
      overlap: similarity(inputTokens, guardTokens(`${candidate.title} ${candidate.text}`)),
    }))
    .filter(entry => entry.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, CANDIDATE_LIMIT)
    .map(entry => entry.candidate);
}

/**
 * The verdict of a write against the candidates. The most serious verdict wins:
 * conflict, then duplicate, refines, merge, clear. Blank text is always clear.
 */
export function judgeWrite(input: WriteInput, candidates: WriteCandidate[]): WriteJudgement {
  const newTokens = guardTokens(`${input.title} ${input.text}`);
  if (newTokens.size === 0) return { verdict: 'clear', with: [] };

  const byVerdict = new Map<WriteVerdict, string[]>();
  const title = input.title.trim().toLowerCase();
  let sameTitle: string[] = [];
  for (const candidate of selectCandidates(input, candidates)) {
    const verdict = compareTokens(newTokens, guardTokens(`${candidate.title} ${candidate.text}`));
    if (verdict !== null) {
      byVerdict.set(verdict, [...(byVerdict.get(verdict) ?? []), candidate.id]);
    } else if (input.kind === 'wiki' && candidate.kind === 'wiki' && candidate.title.trim().toLowerCase() === title) {
      sameTitle = [...sameTitle, candidate.id];
    }
  }

  for (const verdict of ['conflict', 'duplicate', 'refines'] as const) {
    const ids = byVerdict.get(verdict);
    if (ids) return { verdict, with: ids };
  }
  if (sameTitle.length > 0) return { verdict: 'merge', with: sameTitle };
  return { verdict: 'clear', with: [] };
}
