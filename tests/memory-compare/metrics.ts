/**
 * Scores the memory comparison in tests/memory-compare. Pure: no file, process or search I/O.
 *
 * A hit is a returned text that contains the answer of the question. A question has one ranking: the fused list of its
 * phrasings, at most TOP_K items, best first. Each returned text is mapped to the entry it came from by identifyEntry.
 * The questions of the nine memory-compare languages that share a number are one scenario (see scenarioOf), and the
 * decision measure counts each scenario once.
 */

export const TOP_K = 8;
export const RRF_K = 60;
export const BOOTSTRAP_SEED = 20261231;
export const BOOTSTRAP_RESAMPLES = 10000;

export const COMPARE_KINDS = [
  'same-words',
  'other-words',
  'cross-language',
  'changed-decision',
  'other-project',
  'inflection-typo',
  'no-answer',
] as const;
export type CompareKind = (typeof COMPARE_KINDS)[number];
export type AnswerKind = Exclude<CompareKind, 'no-answer'>;
const ANSWER_KINDS: readonly AnswerKind[] = COMPARE_KINDS.filter((kind): kind is AnswerKind => kind !== 'no-answer');

export type Split = 'tune' | 'eval';

/**
 * One returned text. `key` is the entry id when the text maps to one, so that phrasings of one entry merge in fuse.
 * `gateBPass` is the reverie threshold verdict of the text; absent when the reply carries none.
 */
export interface ResultItem {
  key: string;
  entryId: string | null;
  text: string;
  gateBPass?: boolean;
}

export interface IdentifiableEntry {
  id: string;
  title: string;
  body: string;
}

export interface Judgement {
  kind: CompareKind;
  /** The scenario of the question (see scenarioOf). */
  scenario: string;
  split: Split;
  answer: string | undefined;
  /** Entry ids of a correct answer; empty for no-answer and mustHide questions. */
  expected: readonly string[];
  /** Entry id whose text must not be returned to the agent. */
  mustHide: string | undefined;
  /** For changed-decision questions: the older entry the expected one supersedes. */
  supersedes: string | undefined;
  /** The day an asOf question asks about (YYYY-MM-DD). Such questions are reported apart from the combined eval set. */
  asOf?: string;
  /** The fused ranking, best first, at most TOP_K items. */
  ranking: readonly ResultItem[];
  /** Returned texts of the mustHide entry across all lists of the question, counted before fuse (see leaksIn). Optional. */
  leaksBeforeFuse?: number;
  /** Whether a returned text of any list of the question passed the threshold, counted before fuse (see gateBPassIn). Undefined when it is not decided. */
  gateBPassBeforeFuse?: boolean;
}

export interface Ratio {
  count: number;
  total: number;
  rate: number | null;
}

export interface Summary {
  queries: number;
  /** Mean reciprocal rank at TOP_K over answerable questions; null when there are none. */
  mrr8: number | null;
  hit3: Ratio;
  hit8: Ratio;
  /** Hit at eight per answer kind. */
  byKind: Record<AnswerKind, Ratio>;
  /** No-answer questions that returned any item. */
  falseAnswers: Ratio;
  /**
   * No-answer questions with a returned text that the reverie threshold let through (gateBPass true). Null when any judgement
   * is not decided (no gate verdict before fuse): the count is then not decided, and it is never reported as zero.
   */
  falseAnswersGated: Ratio | null;
  /** Returned texts of a mustHide entry: the larger of the count before fuse and the count in the ranking. Must be 0. */
  mustHideLeaks: number;
  /** changed-decision questions where the expected entry ranks above the entry it supersedes. */
  freshness: Ratio;
}

export interface PairedDiff {
  meanDiff: number;
  /** 2.5th percentile of the bootstrap distribution of the mean difference. */
  lower95: number;
  upper95: number;
}

function normalized(text: string): string {
  return text.normalize('NFC');
}

/** True when the returned text contains the answer, compared after Unicode NFC normalization and case-sensitively. */
export function containsAnswer(text: string, answer: string): boolean {
  return normalized(text).includes(normalized(answer));
}

/**
 * The scenario of a question: the number its id shares across the language versions, so `pl-q001` and `en-q001` are `q001`.
 * An id of another form is a scenario of its own.
 */
export function scenarioOf(id: string): string {
  return /^[a-z]{2}-(q\d+)$/.exec(id)?.[1] ?? id;
}

/**
 * The entry a returned text comes from: the entry whose title or body the text contains, the longest such string wins.
 * Null when no entry's title or body is in the text.
 */
export function identifyEntry(text: string, entries: readonly IdentifiableEntry[]): string | null {
  const haystack = normalized(text);
  let found: string | null = null;
  let length = 0;
  for (const entry of entries) {
    for (const probe of [entry.title, entry.body]) {
      const needle = normalized(probe);
      if (needle.trim() !== '' && haystack.includes(needle) && needle.length > length) {
        found = entry.id;
        length = needle.length;
      }
    }
  }
  return found;
}

/**
 * Reciprocal Rank Fusion over the lists of one question. Each list counts an item once, at its first position, with the
 * share 1 / (RRF_K + rank). A single list keeps its order. The text of an item is the one from its best position. The
 * result is cut to TOP_K.
 */
export function fuse(lists: readonly (readonly ResultItem[])[]): ResultItem[] {
  const scores = new Map<string, { item: ResultItem; score: number; best: number }>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((item, index) => {
      if (seen.has(item.key)) return;
      seen.add(item.key);
      const share = 1 / (RRF_K + index + 1);
      const entry = scores.get(item.key);
      if (entry === undefined) {
        scores.set(item.key, { item, score: share, best: index });
        return;
      }
      entry.score += share;
      if (index < entry.best) {
        entry.item = item;
        entry.best = index;
      }
    });
  }
  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K)
    .map(({ item }) => item);
}

/** Returned texts of the mustHide entry in all lists of one question, counted before fuse cuts them. */
export function leaksIn(lists: readonly (readonly ResultItem[])[], mustHide: string | undefined): number {
  if (mustHide === undefined) return 0;
  return lists.reduce((sum, list) => sum + list.filter(item => item.entryId === mustHide).length, 0);
}

/**
 * Whether a returned text of any list passed the reverie threshold, counted before fuse. Undefined when a returned text of
 * any list carries no gate flag, so the verdict is not decided.
 */
export function gateBPassIn(lists: readonly (readonly ResultItem[])[]): boolean | undefined {
  const items = lists.flat();
  if (items.some(item => item.gateBPass === undefined)) return undefined;
  return items.some(item => item.gateBPass === true);
}

/** A question with an answer that a correct result must contain: not no-answer, not mustHide. */
export function isAnswerable(judgement: Judgement): boolean {
  return judgement.answer !== undefined && judgement.mustHide === undefined && judgement.kind !== 'no-answer';
}

/** 1-based rank of the first item whose text contains the answer, or null. */
function rankOf(judgement: Judgement): number | null {
  const answer = judgement.answer;
  if (answer === undefined) return null;
  const index = judgement.ranking.findIndex(item => containsAnswer(item.text, answer));
  return index < 0 ? null : index + 1;
}

/** One reciprocal rank per answerable question, in input order; 0 when the answer is not in the ranking. */
export function reciprocalRanks(judgements: readonly Judgement[]): number[] {
  return judgements.filter(isAnswerable).map(judgement => {
    const rank = rankOf(judgement);
    return rank === null ? 0 : 1 / rank;
  });
}

/** One flag per answerable question, in input order: whether the answer is within the first k items. */
export function hitFlags(judgements: readonly Judgement[], k: number): boolean[] {
  return judgements.filter(isAnswerable).map(judgement => {
    const rank = rankOf(judgement);
    return rank !== null && rank <= k;
  });
}

function ratioOf(flags: readonly boolean[]): Ratio {
  const count = flags.filter(Boolean).length;
  return { count, total: flags.length, rate: flags.length === 0 ? null : count / flags.length };
}

function gatedFalseAnswersOf(judgements: readonly Judgement[]): Ratio | null {
  if (judgements.some(judgement => judgement.gateBPassBeforeFuse === undefined)) return null;
  const noAnswer = judgements.filter(judgement => judgement.kind === 'no-answer');
  return ratioOf(noAnswer.map(judgement => judgement.gateBPassBeforeFuse === true));
}

export function summarize(judgements: readonly Judgement[]): Summary {
  const answerable = judgements.filter(isAnswerable);
  const reciprocal = reciprocalRanks(answerable);
  const byKind = Object.fromEntries(
    ANSWER_KINDS.map(kind => [
      kind,
      ratioOf(hitFlags(answerable.filter(judgement => judgement.kind === kind), TOP_K)),
    ]),
  ) as Record<AnswerKind, Ratio>;

  const noAnswer = judgements.filter(judgement => judgement.kind === 'no-answer');
  const changed = judgements.filter(
    (judgement): judgement is Judgement & { supersedes: string } =>
      judgement.kind === 'changed-decision' && judgement.supersedes !== undefined && judgement.expected.length === 1,
  );
  const freshFlags = changed.map(judgement => {
    const expected = judgement.expected[0] ?? '';
    const newer = judgement.ranking.findIndex(item => item.entryId === expected);
    const older = judgement.ranking.findIndex(item => item.entryId === judgement.supersedes);
    return newer >= 0 && (older < 0 || newer < older);
  });

  const mustHideLeaks = judgements.reduce((sum, judgement) => {
    if (judgement.mustHide === undefined) return sum;
    const leak = judgement.mustHide;
    const inRanking = judgement.ranking.filter(item => item.entryId === leak).length;
    return sum + Math.max(inRanking, judgement.leaksBeforeFuse ?? 0);
  }, 0);

  return {
    queries: judgements.length,
    mrr8: reciprocal.length === 0 ? null : reciprocal.reduce((sum, value) => sum + value, 0) / reciprocal.length,
    hit3: ratioOf(hitFlags(answerable, 3)),
    hit8: ratioOf(hitFlags(answerable, TOP_K)),
    byKind,
    falseAnswers: ratioOf(noAnswer.map(judgement => judgement.ranking.length > 0)),
    falseAnswersGated: gatedFalseAnswersOf(judgements),
    mustHideLeaks,
    freshness: ratioOf(freshFlags),
  };
}

/** A seeded generator (mulberry32): the same seed gives the same sequence on every platform. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Paired bootstrap over units: resamples the per-unit differences a - b with replacement and reports the mean difference
 * and the 2.5th and 97.5th percentiles of the resampled means. A unit is a question, or a scenario (see scenarioMrrDiff).
 * Same seed, same result. Null without units.
 */
export function pairedBootstrap(
  a: readonly number[],
  b: readonly number[],
  seed: number = BOOTSTRAP_SEED,
  resamples: number = BOOTSTRAP_RESAMPLES,
): PairedDiff | null {
  if (a.length !== b.length) throw new Error('paired samples differ in length');
  const n = a.length;
  if (n === 0) return null;
  const diffs = a.map((value, index) => value - (b[index] ?? 0));
  const random = mulberry32(seed);
  const means = new Float64Array(resamples);
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += diffs[Math.floor(random() * n)] ?? 0;
    means[r] = sum / n;
  }
  means.sort();
  const meanDiff = diffs.reduce((sum, value) => sum + value, 0) / n;
  return {
    meanDiff,
    lower95: means[Math.floor(0.025 * resamples)] ?? meanDiff,
    upper95: means[Math.ceil(0.975 * resamples) - 1] ?? meanDiff,
  };
}

export interface ScenarioDiff extends PairedDiff {
  /** Scenarios the difference counts: one each, however many language versions a scenario has. */
  scenarios: number;
}

/** The mean of the values of each scenario, in the order in which each scenario first appears. */
function meanByScenario(scenarios: readonly string[], values: readonly number[]): number[] {
  const sums = new Map<string, { sum: number; count: number }>();
  scenarios.forEach((scenario, index) => {
    const entry = sums.get(scenario) ?? { sum: 0, count: 0 };
    entry.sum += values[index] ?? 0;
    entry.count += 1;
    sums.set(scenario, entry);
  });
  return [...sums.values()].map(({ sum, count }) => sum / count);
}

/**
 * Paired bootstrap of the reciprocal ranks over scenarios. A scenario is one unit: the mean of its answerable questions, so a
 * scenario in two languages weighs as much as one in nine. `a` and `b` are judged on the same questions in the same order, and
 * only the answerable ones count. Null without answerable questions.
 */
export function scenarioMrrDiff(
  a: readonly Judgement[],
  b: readonly Judgement[],
  seed: number = BOOTSTRAP_SEED,
  resamples: number = BOOTSTRAP_RESAMPLES,
): ScenarioDiff | null {
  const answerableA = a.filter(isAnswerable);
  const answerableB = b.filter(isAnswerable);
  const scenarios = answerableA.map(judgement => judgement.scenario);
  const sameQuestions =
    answerableB.length === scenarios.length && answerableB.every((judgement, index) => judgement.scenario === scenarios[index]);
  if (!sameQuestions) throw new Error('the participants were judged on other questions');
  const diff = pairedBootstrap(
    meanByScenario(scenarios, reciprocalRanks(answerableA)),
    meanByScenario(scenarios, reciprocalRanks(answerableB)),
    seed,
    resamples,
  );
  return diff === null ? null : { ...diff, scenarios: new Set(scenarios).size };
}

/** Questions that a gains on and b loses, minus questions that b gains on and a loses. */
export function netGain(a: readonly boolean[], b: readonly boolean[]): number {
  if (a.length !== b.length) throw new Error('flags differ in length');
  let net = 0;
  a.forEach((value, index) => {
    if (value && !b[index]) net++;
    if (!value && b[index]) net--;
  });
  return net;
}
