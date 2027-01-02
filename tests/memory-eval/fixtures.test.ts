import { describe, expect, it } from 'vitest';
import { titleToSlug } from '../../src/hooks/wiki/storage.js';
import { QUERY_KINDS, SPLITS, type EvalQuery } from './metrics.js';
import {
  EVAL_LANGUAGES,
  EVAL_PROJECTS,
  loadDataset,
  type EvalEntry,
  type EvalLanguage,
} from './run.js';

const ENTRY_COUNT = 60;
const QUERY_COUNT = 30;
const PER_KIND = 5;

/** A calendar date written as YYYY-MM-DD; rejects dates that roll over, such as 2026-02-30. */
function isCalendarDate(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text))
    && new Date(text).toISOString().startsWith(text);
}

/** The date from which an entry holds: its validFrom, or the date it was recorded when it has none. */
function effectiveDate(entry: EvalEntry): string {
  return entry.validFrom ?? entry.created;
}

describe('memory evaluation data', () => {
  it.each(EVAL_LANGUAGES)('%s: entries have the expected shape', (language: EvalLanguage) => {
    const { entries, language: declared } = loadDataset(language);
    expect(declared).toBe(language);
    expect(entries).toHaveLength(ENTRY_COUNT);

    const ids = new Set(entries.map(entry => entry.id));
    expect(ids.size).toBe(ENTRY_COUNT);
    const supersededBy = new Map<string, string>();
    for (const entry of entries) {
      expect(entry.id).toMatch(new RegExp(`^${language}-e\\d{2}$`));
      expect(EVAL_PROJECTS).toContain(entry.project);
      expect(entry.title.trim()).not.toBe('');
      expect(entry.body.trim()).not.toBe('');
      expect(Array.isArray(entry.tags)).toBe(true);
      expect(entry.tags.every(tag => typeof tag === 'string' && tag.trim() !== '')).toBe(true);
      expect(isCalendarDate(entry.created)).toBe(true);
      if (entry.validFrom !== undefined) expect(isCalendarDate(entry.validFrom)).toBe(true);
      if (entry.supersedes !== undefined) {
        expect(ids.has(entry.supersedes)).toBe(true);
        expect(entry.supersedes).not.toBe(entry.id);
        expect(supersededBy.has(entry.supersedes)).toBe(false);
        supersededBy.set(entry.supersedes, entry.id);
      }
    }
  });

  it.each(EVAL_LANGUAGES)('%s: entries replace only entries of their own project and keep page names unique', (language: EvalLanguage) => {
    const { entries } = loadDataset(language);
    const byId = new Map(entries.map(entry => [entry.id, entry] as const));
    for (const entry of entries) {
      if (entry.supersedes !== undefined) {
        expect(byId.get(entry.supersedes)?.project).toBe(entry.project);
      }
    }

    const pages = new Set<string>();
    for (const entry of entries) {
      const page = `${entry.project}/${titleToSlug(entry.title)}`;
      expect(pages.has(page), `page ${page} is written twice`).toBe(false);
      pages.add(page);
    }
  });

  it.each(EVAL_LANGUAGES)('%s: questions have the expected shape and expected ids exist', (language: EvalLanguage) => {
    const dataset = loadDataset(language);
    expect(dataset.queries).toHaveLength(QUERY_COUNT);
    const entries = new Map<string, EvalEntry>(dataset.entries.map(entry => [entry.id, entry] as const));
    const successors = new Map<string, EvalEntry>(dataset.entries.flatMap(entry => (entry.supersedes === undefined ? [] : [[entry.supersedes, entry] as const])));

    const ids = new Set(dataset.queries.map(query => query.id));
    expect(ids.size).toBe(QUERY_COUNT);
    for (const query of dataset.queries) {
      expect(query.id).toMatch(new RegExp(`^${language}-q\\d{2}$`));
      expect(EVAL_PROJECTS).toContain(query.project);
      expect(query.text.trim()).not.toBe('');
      expect(QUERY_KINDS).toContain(query.kind);
      expect(SPLITS).toContain(query.split);
      if (query.asOf !== undefined) expect(isCalendarDate(query.asOf)).toBe(true);
      expect(Array.isArray(query.expected)).toBe(true);
      for (const id of query.expected) {
        expect(entries.has(id), `${query.id} expects unknown entry ${id}`).toBe(true);
      }
      checkExpectedProjects(query, entries);
      checkAnswer(query, entries);
      if (query.kind === 'changed-decision' && query.asOf === undefined) {
        for (const id of query.expected) {
          expect(successors.has(id), `${query.id} expects replaced entry ${id} without asOf`).toBe(false);
        }
      }
      if (query.kind === 'changed-decision' && query.asOf !== undefined) {
        for (const id of query.expected) {
          const entry = entries.get(id);
          expect(entry !== undefined && effectiveDate(entry) <= query.asOf, `${query.id} expects ${id}, which does not hold as of ${query.asOf}`).toBe(true);
          const successor = successors.get(id);
          expect(successor === undefined || effectiveDate(successor) > query.asOf, `${query.id} expects ${id}, which ${successor?.id} replaces as of ${query.asOf}`).toBe(true);
        }
      }
    }
  });

  it.each(EVAL_LANGUAGES)('%s: kinds, splits and asOf are balanced', (language: EvalLanguage) => {
    const { queries } = loadDataset(language);

    for (const kind of QUERY_KINDS) {
      const ofKind = queries.filter(query => query.kind === kind);
      expect(ofKind, `kind ${kind}`).toHaveLength(PER_KIND);
      for (const split of SPLITS) {
        expect(ofKind.some(query => query.split === split), `kind ${kind} has no ${split} question`).toBe(true);
      }
    }

    const changed = queries.filter(query => query.kind === 'changed-decision');
    expect(changed.some(query => query.asOf !== undefined)).toBe(true);
    expect(changed.some(query => query.asOf === undefined)).toBe(true);
    for (const split of SPLITS) {
      expect(queries.filter(query => query.split === split)).toHaveLength(QUERY_COUNT / SPLITS.length);
    }
  });
});

/** Each kind of question points at entries of the project it is about. */
function checkExpectedProjects(query: EvalQuery, entries: Map<string, EvalEntry>): void {
  if (query.kind === 'no-answer') {
    expect(query.expected).toEqual([]);
    return;
  }
  expect(query.expected.length, `${query.id} expects no entry`).toBeGreaterThan(0);
  for (const id of query.expected) {
    const entry = entries.get(id);
    if (query.kind === 'other-project') {
      expect(entry?.project, `${query.id} expects an entry of its own project`).not.toBe(query.project);
    } else {
      expect(entry?.project, `${query.id} expects an entry of another project`).toBe(query.project);
    }
  }
}

/**
 * A question with expected entries has an answer: a text that the body of each expected entry contains and the body of
 * no other entry contains. A question without expected entries has no answer field.
 */
function checkAnswer(query: EvalQuery, entries: Map<string, EvalEntry>): void {
  if (query.expected.length === 0) {
    expect('answer' in query, `${query.id} has an answer without an expected entry`).toBe(false);
    return;
  }
  const answer = query.answer ?? '';
  expect(answer, `${query.id} has no answer`).not.toBe('');
  for (const [id, entry] of entries) {
    const contains = entry.body.includes(answer);
    const expected = query.expected.includes(id);
    expect(contains, `${query.id} answer ${contains ? 'is in' : 'is not in'} ${id}`).toBe(expected);
  }
}
