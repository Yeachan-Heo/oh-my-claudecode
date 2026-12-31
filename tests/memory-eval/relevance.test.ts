import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { type AnswerKind, type MemoryMetrics, QUERY_KINDS } from './metrics.js';
import { EVAL_LANGUAGES, loadDataset, measureAll, type MemoryEvalBaseline } from './run.js';

/** One measurement searches every question of every language, so it needs more than the default timeout. */
const MEASURE_TIMEOUT = 600_000;

/**
 * Questions of one language that may get worse on eval before the test fails. A single worse question is not enforced
 * here; the report of the change must explain it.
 */
const BLOCKING_WORSENED = 2;

const BASELINE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'baseline.json');

const ANSWER_KINDS = QUERY_KINDS.filter((kind): kind is AnswerKind => kind !== 'no-answer');

let measured: MemoryEvalBaseline | undefined;

function current(): MemoryEvalBaseline {
  if (measured === undefined) throw new Error('the measurement did not run');
  return measured;
}

describe('memory relevance measurement', () => {
  beforeAll(async () => {
    measured = await measureAll();
  }, MEASURE_TIMEOUT);

  it('reports every language with the question counts of its dataset', () => {
    const { languages } = current();
    for (const language of EVAL_LANGUAGES) {
      const { queries } = loadDataset(language);
      const { all, tune, eval: evaluation } = languages[language];
      expect(all.queries, `${language}: all`).toBe(queries.length);
      expect(tune.queries, `${language}: tune`).toBe(queries.filter(query => query.split === 'tune').length);
      expect(evaluation.queries, `${language}: eval`).toBe(queries.filter(query => query.split === 'eval').length);
    }
  });

  it('gives the same measurement on a second run', async () => {
    expect(await measureAll()).toEqual(current());
  }, MEASURE_TIMEOUT);

  it.runIf(existsSync(BASELINE_PATH))('does not get worse than baseline.json', () => {
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf-8')) as MemoryEvalBaseline;
    const now = current();

    for (const language of EVAL_LANGUAGES) {
      const before = baseline.languages[language];
      const after = now.languages[language];

      // The baseline must describe the same questions; otherwise the comparison measures the dataset, not the search.
      for (const split of ['all', 'eval'] as const) {
        expect(after[split].queries, `${language} ${split}: question count`).toBe(before[split].queries);
        for (const kind of ANSWER_KINDS) {
          expect(after[split].topThree[kind].total, `${language} ${split}: ${kind} total`).toBe(
            before[split].topThree[kind].total,
          );
        }
        expect(after[split].falseAnswers.total, `${language} ${split}: no-answer total`).toBe(
          before[split].falseAnswers.total,
        );
      }

      // Questions that now miss their entry, plus questions that now get an answer although none exists, on eval.
      // A count is taken per kind, so a gain in one kind never hides a loss in another.
      const lost = ANSWER_KINDS.reduce(
        (sum, kind) => sum + Math.max(0, before.eval.topThree[kind].count - after.eval.topThree[kind].count),
        0,
      );
      const falseAnswers = Math.max(0, after.eval.falseAnswers.count - before.eval.falseAnswers.count);
      expect(lost + falseAnswers, `${language}: questions that got worse on eval`).toBeLessThan(BLOCKING_WORSENED);

      // Violations are absolute conditions; the baseline may already hold some, and a change must not add more.
      for (const key of Object.keys(before.all.violations) as (keyof MemoryMetrics['violations'])[]) {
        expect(after.all.violations[key], `${language}: ${key}`).toBeLessThanOrEqual(before.all.violations[key]);
      }
    }
  });
});
