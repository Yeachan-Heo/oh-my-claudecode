import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { topicQueryOf, wordsOf } from '../../src/hooks/memory-recall/candidates.js';
import { runRecall } from '../../src/hooks/memory-recall/recall.js';
import { refreshIndex } from '../../src/hooks/wiki/memory-index.js';
import { titleToSlug, writePage } from '../../src/hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION } from '../../src/hooks/wiki/types.js';
import { type AnswerKind, type MemoryMetrics, QUERY_KINDS } from './metrics.js';
import { EVAL_LANGUAGES, type EvalLanguage, loadDataset, measureAll, type MemoryEvalBaseline } from './run.js';

/** One measurement searches every question of every language, so it needs more than the default timeout. */
const MEASURE_TIMEOUT = 600_000;

/**
 * Questions of one language that may get worse on eval before the test fails. A single worse question is not enforced
 * here; the report of the change must explain it.
 */
const BLOCKING_WORSENED = 2;

/**
 * Ordinary prompts of one language that may get memory: none. The value is set by design, not by a measurement, so a
 * language that gets memory fails with its count. Each language has its own entry, so one can be changed alone.
 */
const ORDINARY_MAX_WITH_MEMORY: Record<EvalLanguage, number> = {
  en: 0,
  pl: 0,
  de: 0,
  es: 0,
  tr: 0,
  ar: 0,
  ja: 0,
  zh: 0,
};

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

  // Not tied to baseline.json: it runs on every checkout, whether or not the baseline file exists.
  it('gives memory to no more ordinary prompts than the language threshold', () => {
    const { languages } = current();
    for (const language of EVAL_LANGUAGES) {
      const { count, total } = languages[language].ordinary;
      expect(
        count,
        `${language}: ordinary prompts that got memory, of ${total}; the threshold is ${ORDINARY_MAX_WITH_MEMORY[language]}`,
      ).toBeLessThanOrEqual(ORDINARY_MAX_WITH_MEMORY[language]);
    }
  });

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

      // Ordinary prompts: the baseline must hold the same prompts, and no more of them may get memory.
      expect(after.ordinary.total, `${language}: ordinary total`).toBe(before.ordinary.total);
      expect(after.ordinary.count, `${language}: ordinary count`).toBeLessThanOrEqual(before.ordinary.count);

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

/**
 * A positive control in each language: the text of one entry, given as a prompt, gets context from the page of that entry.
 * The gate of a language that stops giving memory fails here with the name of that language.
 */
describe.each(EVAL_LANGUAGES)('recall gate positive control (%s)', language => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('gives context for a prompt with the text of an entry', async () => {
    const dataset = loadDataset(language);
    const superseded = new Set(dataset.entries.map(candidate => candidate.supersedes));
    const entry = dataset.entries.find(
      candidate =>
        candidate.validFrom === undefined && candidate.supersedes === undefined && !superseded.has(candidate.id),
    );
    if (entry === undefined) throw new Error(`${language}: no entry that is neither superseded nor superseding`);

    const home = realpathSync(mkdtempSync(join(tmpdir(), 'memory-control-home-')));
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-control-')));
    vi.stubEnv('OMC_HOME', home);
    vi.stubEnv('OMC_MEMORY_INDEX', '1');
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      const when = `${entry.created}T00:00:00.000Z`;
      writePage(root, {
        filename: titleToSlug(entry.title),
        content: entry.body,
        frontmatter: {
          title: entry.title,
          tags: entry.tags,
          created: when,
          updated: when,
          sources: [],
          links: [],
          category: 'decision',
          confidence: 'high',
          schemaVersion: WIKI_SCHEMA_VERSION,
        },
      });
      await refreshIndex(root);
      const result = await runRecall({
        cwd: root,
        root,
        utilityRoot: root,
        sessionId: `positive-control-${language}`,
        prompt: entry.body,
        env: { OMC_MEMORY_RECALL: 'on', OMC_MEMORY_RECALL_GATE: 'local' },
        now: Date.now(),
      });
      expect(result.context, `${language}: entry ${entry.id} given as a prompt`).not.toBeNull();
      // The gate names the page of the entry: its title (pointer) or its text (injected).
      const context = result.context ?? '';
      expect(
        context.includes(entry.title) || context.includes(entry.body),
        `${language}: the page of ${entry.id} is named or shown in the context`,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('topicQueryOf and wordsOf read the auxiliary and the pronoun of a question with the memory switch', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps CAN and IT as topic words without OMC_MEMORY', () => {
    vi.stubEnv('OMC_MEMORY', '');
    expect(topicQueryOf('Can you cancel it?')).toBe('Can cancel it');
    expect(wordsOf('Remember the CAN speed?')).toEqual(new Set(['can', 'speed']));
  });

  it('drops a plain can and it as stop words under OMC_MEMORY=1 but keeps the all-caps acronym CAN', () => {
    vi.stubEnv('OMC_MEMORY', '1');
    expect(topicQueryOf('Can you cancel it?')).toBe('cancel');
    expect(topicQueryOf('Can it cancel the booking?')).toBe('cancel booking');
    expect(wordsOf('Remember the CAN speed?')).toEqual(new Set(['can', 'speed']));
    expect(wordsOf('Remember the can speed?')).toEqual(new Set(['speed']));
  });
});
