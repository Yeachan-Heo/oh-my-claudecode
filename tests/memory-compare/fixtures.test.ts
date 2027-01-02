/**
 * Checks the nine public sets in tests/fixtures/memory-compare: the counts, the distribution of the question kinds per
 * split, unique ids, valid dates, references to existing entries, answers that occur only in the expected entry, a
 * later date for the entry that replaces a conflicting one, and no whole word shared by an other-words question with its
 * expected entry (ja, zh and ko are reviewed by hand). A missing file fails its language.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { COMPARE_KINDS, type CompareKind, type Split } from './metrics.js';
import { type CompareDataset, type CompareEntry, readDatasetFile } from './run.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'memory-compare');
const LANGUAGES = ['ar', 'de', 'en', 'es', 'ja', 'ko', 'pl', 'tr', 'zh'] as const;
const ENTRY_COUNT = 120;
const QUERY_COUNT = 90;

/** Questions per kind and split: 60 to evaluate and 30 to tune in all. */
const KIND_COUNTS: Record<CompareKind, Record<Split, number>> = {
  'same-words': { eval: 0, tune: 0 },
  'other-words': { eval: 12, tune: 6 },
  'cross-language': { eval: 10, tune: 4 },
  'changed-decision': { eval: 12, tune: 6 },
  'other-project': { eval: 12, tune: 6 },
  'inflection-typo': { eval: 5, tune: 3 },
  'no-answer': { eval: 9, tune: 5 },
};

const SPLITS: readonly Split[] = ['eval', 'tune'];

/** Languages whose words are not separated by spaces: their other-words questions are checked by hand. */
const MANUAL_WORD_REVIEW: readonly string[] = ['ja', 'zh', 'ko'];
/** Shorter words are too common to count as a shared word. */
const SHARED_WORD_MIN_LENGTH = 4;

/** Unicode NFC, the normalization the metrics compare texts with. */
function normalize(text: string): string {
  return text.normalize('NFC');
}

/** The distinct lowercase whole words of a text that are long enough to count as shared. */
function sharedWordsOf(text: string): Set<string> {
  const words = normalize(text).toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u);
  return new Set(words.filter(word => [...word].length >= SHARED_WORD_MIN_LENGTH));
}

/** True for a YYYY-MM-DD string that names a real calendar day. */
function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Every rule a public set must meet. Returns one line per violation; each line names the language and the id. */
function problemsOf(lang: string, dataset: CompareDataset): string[] {
  const problems: string[] = [];
  const report = (id: string, message: string): void => {
    problems.push(`${lang} ${id}: ${message}`);
  };

  if (dataset.language !== lang) report('file', `declares language ${dataset.language}`);
  if (dataset.entries.length !== ENTRY_COUNT) report('file', `has ${dataset.entries.length} entries, expected ${ENTRY_COUNT}`);
  if (dataset.queries.length !== QUERY_COUNT) report('file', `has ${dataset.queries.length} questions, expected ${QUERY_COUNT}`);

  const entries = new Map<string, CompareEntry>();
  for (const entry of dataset.entries) {
    if (entries.has(entry.id)) report(entry.id, 'duplicate entry id');
    entries.set(entry.id, entry);
    if (!isCalendarDate(entry.created)) report(entry.id, `created ${entry.created} is not a valid date`);
  }

  const queryIds = new Set<string>();
  const counts = new Map<string, number>();
  for (const query of dataset.queries) {
    if (queryIds.has(query.id)) report(query.id, 'duplicate question id');
    queryIds.add(query.id);
    const key = `${query.kind} ${query.split}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);

    for (const id of query.expected) {
      if (!entries.has(id)) report(query.id, `expected entry ${id} does not exist`);
    }
    if (query.mustHide !== undefined && !entries.has(query.mustHide)) {
      report(query.id, `mustHide entry ${query.mustHide} does not exist`);
    }

    if (query.kind === 'no-answer') {
      if (query.expected.length !== 0 || query.mustHide !== undefined || query.answer !== undefined) {
        report(query.id, 'no-answer question has an expected entry, a mustHide entry or an answer');
      }
      continue;
    }

    const named = [...query.expected, ...(query.mustHide === undefined ? [] : [query.mustHide])];
    const [targetId] = named;
    if (named.length !== 1 || targetId === undefined) {
      report(query.id, 'must name exactly one entry, in expected or in mustHide');
      continue;
    }

    if (query.kind === 'other-words' && !MANUAL_WORD_REVIEW.includes(lang)) {
      const questionWords = sharedWordsOf(query.text);
      for (const id of query.expected) {
        const entry = entries.get(id);
        if (entry === undefined) continue;
        const entryWords = new Set([
          ...sharedWordsOf(entry.title),
          ...sharedWordsOf(entry.body),
          ...entry.tags.flatMap(tag => [...sharedWordsOf(tag)]),
        ]);
        for (const word of questionWords) {
          if (entryWords.has(word)) {
            problems.push(`${lang}.json ${query.id}: other-words question shares the word "${word}" with expected entry ${id}`);
          }
        }
      }
    }

    if (query.answer === undefined || query.answer === '') {
      report(query.id, 'answer is missing');
      continue;
    }

    const target = entries.get(targetId);
    if (target === undefined) continue;
    const answer = normalize(query.answer);
    if (!normalize(target.body).includes(answer)) report(query.id, `answer is not in the body of ${targetId}`);
    for (const other of dataset.entries) {
      if (other.id === targetId) continue;
      if (normalize(other.title).includes(answer) || normalize(other.body).includes(answer)) {
        report(query.id, `answer also appears in ${other.id}`);
      }
    }

    if (query.kind === 'changed-decision') {
      const older = target.supersedes === undefined ? undefined : entries.get(target.supersedes);
      if (older === undefined) report(query.id, `expected entry ${targetId} does not replace an older entry`);
      else if (target.created <= older.created) report(query.id, `expected entry ${targetId} is not dated after ${older.id}`);
    }
  }

  for (const kind of COMPARE_KINDS) {
    for (const split of SPLITS) {
      const found = counts.get(`${kind} ${split}`) ?? 0;
      const wanted = KIND_COUNTS[kind][split];
      if (found !== wanted) report('file', `${kind} ${split} has ${found} questions, expected ${wanted}`);
    }
  }
  return problems;
}

for (const lang of LANGUAGES) {
  describe(`memory-compare public set ${lang}`, () => {
    it('meets the counts, the kind distribution and the answer rules', () => {
      const file = `${lang}.json`;
      if (!existsSync(join(FIXTURE_DIR, file))) throw new Error(`${lang}: ${file} is missing`);
      const dataset = readDatasetFile(join(FIXTURE_DIR, file), lang);
      expect(problemsOf(lang, dataset)).toEqual([]);
    });
  });
}
