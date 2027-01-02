import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { overlayHits, structuredHits } from './adapter-reverie.js';
import { type CompareKind, type Judgement, type ResultItem, type Split, summarize } from './metrics.js';
import { questionsSha256 } from './phrasings.js';
import {
  assertOutsideGit,
  benchmarkLibrary,
  benchmarkQueries,
  checkPhrasingsCurrent,
  checkScenarios,
  judge,
  measure,
  type CompareDataset,
  type CompareQuery,
  type NamedDataset,
  type Participant,
  type ParticipantOutcome,
  participantReports,
  type Phrasings,
  parsePhrasings,
  readDatasetFile,
  readEvalFile,
  type SearchTiming,
  searchesOf,
} from './run.js';

const created: string[] = [];

/** A new temporary folder, resolved so that its path is the one the system reports. Removed after each test. */
function tempDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-compare-test-')));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The message of the error a function throws, or an empty string when it throws none. */
function messageOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? error.message : '';
  }
  return '';
}

/** A judged question whose ranking holds the given texts, best first. */
function judgement(split: Split, answer: string, texts: readonly string[], asOf?: string, scenario = 'q001'): Judgement {
  const kind: CompareKind = 'other-words';
  return {
    kind,
    scenario,
    split,
    answer,
    expected: ['entry-a'],
    mustHide: undefined,
    supersedes: undefined,
    asOf,
    ranking: texts.map((text, index) => ({ key: `key-${index}`, entryId: null, text })),
  };
}

const HIT = ['SECRET-TEXT with SECRET-ANSWER'];
const MISS = ['SECRET-TEXT only'];

describe('assertOutsideGit', () => {
  it('accepts a private file in a folder with no repository above it', () => {
    const file = join(tempDir(), 'private.json');
    writeFileSync(file, '{}');
    expect(() => assertOutsideGit(file)).not.toThrow();
  });

  it('refuses a file inside a repository folder', () => {
    const repo = tempDir();
    mkdirSync(join(repo, '.git'));
    const file = join(repo, 'private.json');
    writeFileSync(file, '{}');
    expect(() => assertOutsideGit(file)).toThrow('inside a git repository');
  });

  it('refuses a file inside a worktree marked by a .git file', () => {
    const worktree = tempDir();
    writeFileSync(join(worktree, '.git'), 'gitdir: elsewhere');
    const file = join(worktree, 'private.json');
    writeFileSync(file, '{}');
    expect(() => assertOutsideGit(file)).toThrow('inside a git repository');
  });

  it('refuses a file inside a .git folder', () => {
    const dir = tempDir();
    mkdirSync(join(dir, '.git'));
    const file = join(dir, '.git', 'private.json');
    writeFileSync(file, '{}');
    expect(() => assertOutsideGit(file)).toThrow('inside a git repository');
  });

  it('refuses a link from outside into a repository', () => {
    const repo = tempDir();
    mkdirSync(join(repo, '.git'));
    writeFileSync(join(repo, 'private.json'), '{}');
    const outside = tempDir();
    const link = join(outside, 'link');
    symlinkSync(repo, link, 'junction');
    expect(() => assertOutsideGit(join(link, 'private.json'))).toThrow('inside a git repository');
  });
});

describe('readDatasetFile', () => {
  it('names the label only when the file cannot be read', () => {
    const dir = tempDir();
    const message = messageOf(() => readDatasetFile(join(dir, 'missing.json'), 'private set'));
    expect(message).toBe('private set: cannot be read');
    expect(message).not.toContain(dir);
  });

  it('refuses a question with expected entries and no answer', () => {
    const dir = tempDir();
    const file = join(dir, 'set.json');
    const query = { id: 'q9', project: 'p', lang: 'en', text: 't', kind: 'other-words', expected: ['e1'], split: 'eval' };
    writeFileSync(file, JSON.stringify({ language: 'en', entries: [], queries: [query] }));
    expect(messageOf(() => readDatasetFile(file, 'set en'))).toBe('set en: a question has expected entries but no answer');
  });

  it('refuses a mustHide that is a list rather than one entry id', () => {
    const dir = tempDir();
    const file = join(dir, 'set.json');
    const query = {
      id: 'q1',
      project: 'p',
      lang: 'en',
      text: 't',
      kind: 'no-answer',
      expected: [],
      split: 'eval',
      mustHide: ['e1', 'e2'],
    };
    writeFileSync(file, JSON.stringify({ language: 'en', entries: [], queries: [query] }));
    expect(messageOf(() => readDatasetFile(file, 'set en'))).toBe('set en: mustHide must be a string');
  });
});

describe('readEvalFile', () => {
  const evalSet = {
    language: 'en',
    entries: [
      { id: 'en-e01', project: 'bakery', title: 'Starter', body: 'Feed it twice.', tags: ['starter'], created: '2026-03-04' },
      { id: 'en-e02', project: 'port-booking', title: 'Deposit', body: 'Thirty percent.', tags: ['deposit'], created: '2026-03-05' },
      { id: 'en-e03', project: 'port-booking', title: 'Unused', body: 'Unused text.', tags: [], created: '2026-03-06' },
    ],
    queries: [
      { id: 'en-q01', project: 'bakery', text: 'how often', kind: 'same-words', expected: ['en-e01'], split: 'eval', answer: 'Feed it twice' },
      { id: 'en-q02', project: 'bakery', text: 'deposit?', kind: 'other-project', expected: ['en-e02'], split: 'eval', answer: 'Thirty percent' },
      { id: 'en-q03', project: 'bakery', text: 'tune only', kind: 'other-project', expected: ['en-e03'], split: 'tune', answer: 'Unused text' },
      { id: 'en-q04', project: 'bakery', text: 'nothing here', kind: 'no-answer', expected: [], split: 'eval' },
      { id: 'en-q05', project: 'bakery', text: 'as of', kind: 'changed-decision', expected: ['en-e01'], split: 'eval', answer: 'Feed it twice', asOf: '2026-03-04' },
    ],
  };

  function writeSet(value: unknown): string {
    const file = join(tempDir(), 'en.json');
    writeFileSync(file, JSON.stringify(value));
    return file;
  }

  it('keeps every entry and only the eval questions, and types the entries as memory-eval', () => {
    const dataset = readEvalFile(writeSet(evalSet), 'eval set en', 'en');
    expect(dataset.entries).toHaveLength(3);
    expect(dataset.entries.every(entry => entry.type === 'memory-eval')).toBe(true);
    expect(dataset.queries.map(query => query.id)).toEqual(['en-q01', 'en-q02', 'en-q04', 'en-q05']);
  });

  it('makes every memory-eval entry other-consent, whatever the questions name', () => {
    const dataset = readEvalFile(writeSet(evalSet), 'eval set en', 'en');
    expect(dataset.entries.map(entry => entry.place)).toEqual(['other-consent', 'other-consent', 'other-consent']);
  });

  it('keeps the kinds, the asOf day and the language of the questions', () => {
    const dataset = readEvalFile(writeSet(evalSet), 'eval set en', 'en');
    const byId = new Map(dataset.queries.map(query => [query.id, query] as const));
    expect(byId.get('en-q01')?.kind).toBe('same-words');
    expect(byId.get('en-q05')?.asOf).toBe('2026-03-04');
    expect(byId.get('en-q01')?.lang).toBe('en');
  });

  it('refuses an eval question with expected entries and no answer', () => {
    const broken = JSON.parse(JSON.stringify(evalSet)) as { queries: Array<{ answer?: string }> };
    delete broken.queries[1]?.answer;
    expect(messageOf(() => readEvalFile(writeSet(broken), 'eval set en', 'en'))).toBe(
      'eval set en: a question has expected entries but no answer',
    );
  });

  it('refuses a file of another language', () => {
    expect(messageOf(() => readEvalFile(writeSet(evalSet), 'eval set de', 'de'))).toBe('eval set de: declares another language');
  });
});

describe('benchmarkLibrary', () => {
  it('holds the given number of invented entries in one project, and no questions', () => {
    const library = benchmarkLibrary(3);
    expect(library.entries.map(entry => entry.id)).toEqual(['bench-0', 'bench-1', 'bench-2']);
    expect(new Set(library.entries.map(entry => entry.project))).toEqual(new Set(['bench']));
    expect(library.queries).toEqual([]);
  });
});

describe('judge', () => {
  const dataset = {
    language: 'en',
    entries: [
      { id: 'e1', project: 'p', place: 'project' as const, type: 'fact', title: 'Title one', body: 'Body one', tags: [], created: '2026-01-01' },
      { id: 'leak', project: 'p', place: 'project' as const, type: 'fact', title: 'Secret title', body: 'Secret body', tags: [], created: '2026-01-01' },
    ],
    queries: [
      {
        id: 'q1',
        project: 'p',
        lang: 'en',
        text: 't',
        kind: 'other-words' as const,
        expected: ['e1'],
        split: 'eval' as const,
        answer: 'Body one',
        mustHide: 'leak',
      },
      {
        id: 'q2',
        project: 'p',
        lang: 'en',
        text: 'u',
        kind: 'changed-decision' as const,
        expected: ['e1'],
        split: 'eval' as const,
        answer: 'Body one',
        asOf: '2026-01-02',
      },
    ],
  };

  it('keeps the gate flag of the best-position text through the fuse of the phrasings', () => {
    const searches = [
      { qid: 'q1', project: 'p', text: 'first' },
      { qid: 'q1', project: 'p', text: 'second' },
    ];
    const hits = [
      [{ text: 'Secret body', gateBPass: true }, { text: 'Body one', gateBPass: false }],
      [{ text: 'Body one', gateBPass: true }],
    ];
    const [first] = judge(dataset, searches, hits);
    expect(first?.ranking.map(item => [item.entryId, item.gateBPass])).toEqual([
      ['e1', true],
      ['leak', true],
    ]);
  });

  it('counts the mustHide texts of every list before the fuse, not only those left in the ranking', () => {
    const searches = [
      { qid: 'q1', project: 'p', text: 'first' },
      { qid: 'q1', project: 'p', text: 'second' },
      { qid: 'q2', project: 'p', text: 'third' },
    ];
    const hits = [[{ text: 'Body one' }, { text: 'Secret body' }], [{ text: 'Secret body' }], [{ text: 'Body one' }]];
    const judged = judge(dataset, searches, hits);
    expect(judged[0]?.leaksBeforeFuse).toBe(2);
    expect(judged[0]?.ranking.filter(item => item.entryId === 'leak')).toHaveLength(1);
    expect(summarize(judged).mustHideLeaks).toBe(2);
    expect(judged[1]?.leaksBeforeFuse).toBe(0);
  });

  it('decides the gate verdict of a question from every list before the fuse, not from the fused ranking', () => {
    const noAnswerSet: CompareDataset = {
      ...dataset,
      queries: [{ id: 'q3', project: 'p', lang: 'en', text: 'v', kind: 'no-answer', expected: [], split: 'eval' }],
    };
    const searches = [
      { qid: 'q3', project: 'p', text: 'first' },
      { qid: 'q3', project: 'p', text: 'second' },
    ];
    // Eight texts of each list hold the top eight places of the fuse; the threshold-passing text is ninth in the second list.
    const first = Array.from({ length: 8 }, (_, index) => ({ text: `first ${index}`, gateBPass: false }));
    const second = [
      ...Array.from({ length: 8 }, (_, index) => ({ text: `second ${index}`, gateBPass: false })),
      { text: 'Secret body', gateBPass: true },
    ];
    const judged = judge(noAnswerSet, searches, [first, second]);
    expect(judged[0]?.ranking.some(item => item.text === 'Secret body')).toBe(false);
    expect(judged[0]?.gateBPassBeforeFuse).toBe(true);
    expect(summarize(judged).falseAnswersGated).toEqual({ count: 1, total: 1, rate: 1 });
  });

  it('carries the asOf day of a question into its judgement', () => {
    const searches = [
      { qid: 'q1', project: 'p', text: 'first' },
      { qid: 'q2', project: 'p', text: 'third' },
    ];
    const [, second] = judge(dataset, searches, [[], [{ text: 'Body one' }]]);
    expect(second?.asOf).toBe('2026-01-02');
  });
});

describe('readDatasetFile errors', () => {
  it('names the field of a bad value without quoting the value', () => {
    const dir = tempDir();
    const file = join(dir, 'private.json');
    const entry = {
      id: 'e1',
      project: 'p',
      place: 'SECRET-PLACE',
      type: 'fact',
      title: 't',
      body: 'b',
      tags: [],
      created: '2026-01-01',
    };
    writeFileSync(file, JSON.stringify({ language: 'en', entries: [entry], queries: [] }));
    const message = messageOf(() => readDatasetFile(file, 'private set'));
    expect(message).toBe('private set: place has a value that is not allowed');
    expect(message).not.toContain('SECRET');
  });
});

describe('benchmarkQueries', () => {
  const size = 1000;
  const count = 20;

  it('gives one distinct query per sample, and each names the invented entry with its number', () => {
    const queries = benchmarkQueries(size, count);
    const library = benchmarkLibrary(size);
    expect(queries).toHaveLength(count);
    expect(new Set(queries).size).toBe(count);
    for (const query of queries) {
      const number = Number(query.split(' ').pop());
      expect(library.entries[number]?.body.includes(query)).toBe(true);
    }
  });

  it('gives the same list on every call', () => {
    expect(benchmarkQueries(size, count)).toEqual(benchmarkQueries(size, count));
  });
});

describe('searchesOf', () => {
  const dataset: CompareDataset = {
    language: 'pl',
    entries: [],
    queries: [{ id: 'pl-q1', project: 'p', lang: 'pl', text: 'own text', kind: 'same-words', expected: [], split: 'eval' }],
  };

  it('searches the own text of a question first, then its phrasings', () => {
    const searches = searchesOf(dataset, new Map([['pl-q1', ['first phrasing', 'second phrasing']]]));
    expect(searches.map(search => search.text)).toEqual(['own text', 'first phrasing', 'second phrasing']);
  });

  it('searches a question without phrasings with its own text only', () => {
    expect(searchesOf(dataset, new Map()).map(search => search.text)).toEqual(['own text']);
  });
});

/** A participant that answers every search with the given reply, which holds `hits` hits. With timingFails, its library search throws. */
function fakeParticipant(name: string, reply: string, timingFails = false, hits = 1): Participant {
  const program = { name, search: async () => reply, countHits: () => hits };
  return {
    name,
    omc: name.startsWith('omc'),
    available: async () => ({ ok: true }),
    run: async (_dataset, searches) => searches.map(() => [{ text: reply }]),
    withLibrary: async (_library, work) => {
      if (timingFails) throw new Error('the clock was not started');
      return work(program, 'project');
    },
  };
}

const ONE_QUESTION: NamedDataset = {
  name: 'pl',
  isPublic: true,
  dataset: {
    language: 'pl',
    entries: [],
    queries: [{ id: 'pl-q1', project: 'p', lang: 'pl', text: 'own text', kind: 'no-answer', expected: [], split: 'eval' }],
  },
};

describe('measure', () => {
  const library = benchmarkLibrary(3);

  it('keeps the judgements when the search time fails, and gives the reason of the time', async () => {
    const outcome = await measure(fakeParticipant('omc-w', 'text', true), [ONE_QUESTION], library, new Map());
    expect(outcome.status).toBe('ran');
    expect(outcome.sets?.get('pl')).toHaveLength(1);
    expect(outcome.search?.reason).toBe('the clock was not started');
    expect(outcome.search?.hits).toBeNull();
  });

  it('gives a reason to the search time of a participant that finds no hit', async () => {
    const participant = fakeParticipant('pamiec-overlay', 'no entries', false, 0);
    const outcome = await measure(participant, [ONE_QUESTION], library, new Map());
    expect(outcome.search?.hits).toBe(0);
    expect(outcome.search?.reason).toBe('a search of the library found no hit');
  });

  it('gives no reason to the search time of a participant that finds a hit', async () => {
    const outcome = await measure(fakeParticipant('omc-l', 'hit'), [ONE_QUESTION], library, new Map());
    expect(outcome.search?.hits).toBe(1);
    expect(outcome.search?.reason).toBeNull();
  });

  it('searches the public sets with their phrasings, and the private set with its own texts only', async () => {
    const seen: Record<string, string[]> = {};
    const participant: Participant = {
      ...fakeParticipant('omc-w', ''),
      run: async (dataset, searches) => {
        seen[dataset.language] = searches.map(search => search.text);
        return searches.map(() => []);
      },
    };
    const privateSet: NamedDataset = {
      name: 'private',
      isPublic: false,
      dataset: { ...ONE_QUESTION.dataset, language: 'private', queries: [{ ...ONE_QUESTION.dataset.queries[0], text: 'private text' }] },
    };
    const phrasings = new Map([['pl-q1', ['phrasing one', 'phrasing two']]]);
    await measure(participant, [ONE_QUESTION, privateSet], library, phrasings);
    expect(seen.pl).toEqual(['own text', 'phrasing one', 'phrasing two']);
    expect(seen.private).toEqual(['private text']);
  });
});

describe('checkPhrasingsCurrent', () => {
  const questions = [
    { id: 'a', text: 'one' },
    { id: 'b', text: 'two' },
  ];
  const fileFor = (checksum: string, count = 2): Phrasings => ({
    model: 'test-model',
    questions: count,
    questionsSha256: checksum,
    sha256: 'file',
    lists: new Map(),
  });

  it('accepts a file written for the same question texts, in any order', () => {
    expect(() => checkPhrasingsCurrent(fileFor(questionsSha256(questions)), [...questions].reverse())).not.toThrow();
  });

  it('refuses a file whose checksum differs, without naming a question', () => {
    const changed = [{ id: 'a', text: 'one' }, { id: 'b', text: 'changed' }];
    const message = messageOf(() => checkPhrasingsCurrent(fileFor(questionsSha256(questions)), changed));
    expect(message).toBe('phrasings: the file is stale: a question text changed since it was written');
  });

  it('refuses a file whose question count differs from QUESTION_FILES', () => {
    const message = messageOf(() => checkPhrasingsCurrent(fileFor(questionsSha256(questions), 3), questions));
    expect(message).toBe('phrasings: the file is stale: its question count differs from QUESTION_FILES');
  });
});

describe('overlayHits', () => {
  it('reads the text lines of the overlay in their order, without dates', () => {
    const titles = new Set(['first note', 'second note', 'third note']);
    expect(overlayHits('- 2026-12-31 first note\n- second note\n- 2026-01-02 third note', titles)).toEqual([
      { text: 'first note' },
      { text: 'second note' },
      { text: 'third note' },
    ]);
  });

  it('reads no entries as an empty list', () => {
    expect(overlayHits('no entries', new Set())).toEqual([]);
  });

  it('refuses an unknown reply without repeating it', () => {
    const message = messageOf(() => overlayHits('SECRET-REPLY', new Set()));
    expect(message).toBe('memory_recall replied with an unknown shape');
    expect(message).not.toContain('SECRET');
  });
});

describe('structuredHits', () => {
  it('keeps gate_b_pass of each candidate as gateBPass, in composite score order', () => {
    const hits = structuredHits({
      candidates: [
        { content: 'low', composite_score: 0.2, gate_b_pass: true },
        { content: 'high', composite_score: 0.9, gate_b_pass: false },
      ],
    });
    expect(hits).toEqual([
      { text: 'high', gateBPass: false },
      { text: 'low', gateBPass: true },
    ]);
  });

  it('gives a hit without gateBPass when its candidate carries no gate_b_pass', () => {
    const [hit] = structuredHits({ candidates: [{ content: 'no flag' }] });
    expect(hit).toEqual({ text: 'no flag' });
    expect(hit && 'gateBPass' in hit).toBe(false);
  });

  it('refuses a gate_b_pass that is not a boolean without repeating the value', () => {
    const message = messageOf(() => structuredHits({ candidates: [{ content: 'x', gate_b_pass: 'SECRET-FLAG' }] }));
    expect(message).toBe('memory_recall returned a candidate whose gate_b_pass is not a boolean');
    expect(message).not.toContain('SECRET');
  });
});

describe('parsePhrasings', () => {
  it('reads the model, the question count, the checksum and the phrasings of each question', () => {
    const phrasings = parsePhrasings(
      JSON.stringify({ model: 'test-model', questions: 1, questionsSha256: 'abc', 'pl-q01': ['one', 'two'] }),
    );
    expect(phrasings.model).toBe('test-model');
    expect(phrasings.questions).toBe(1);
    expect(phrasings.questionsSha256).toBe('abc');
    expect(phrasings.lists.get('pl-q01')).toEqual(['one', 'two']);
  });

  it('refuses a file without the checksum, so that it cannot be checked as current', () => {
    expect(messageOf(() => parsePhrasings(JSON.stringify({ model: 'm', questions: 1, 'pl-q01': ['one'] })))).toBe(
      'phrasings: questionsSha256 must be a string',
    );
  });

  it('refuses a question count that differs from the number of lists', () => {
    expect(
      messageOf(() => parsePhrasings(JSON.stringify({ model: 'test-model', questions: 2, questionsSha256: 'abc', 'pl-q01': ['one'] }))),
    ).toBe('phrasings: questions does not match the number of question lists');
  });
});

describe('participantReports', () => {
  /**
   * reverie-default answers one of its two eval questions; reverie-no-forget answers neither; OMC answers both and has one
   * tune question more. The best rival of OMC is reverie-default, by MRR@8 on the combined eval set.
   */
  const outcomes: ParticipantOutcome[] = [
    {
      name: 'reverie-default',
      omc: false,
      status: 'ran',
      sets: new Map([
        [
          'pl',
          [judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'q001'), judgement('eval', 'SECRET-ANSWER', MISS, undefined, 'q002')],
        ],
      ]),
    },
    {
      name: 'reverie-no-forget',
      omc: false,
      status: 'ran',
      sets: new Map([
        [
          'pl',
          [judgement('eval', 'SECRET-ANSWER', MISS, undefined, 'q001'), judgement('eval', 'SECRET-ANSWER', MISS, undefined, 'q002')],
        ],
      ]),
    },
    {
      name: 'omc-w',
      omc: true,
      status: 'ran',
      sets: new Map([
        [
          'pl',
          [
            judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'q001'),
            judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'q002'),
            judgement('tune', 'SECRET-ANSWER', MISS, undefined, 'q003'),
          ],
        ],
      ]),
    },
    { name: 'pamiec-overlay', omc: false, status: 'failed', reason: 'memory server exited' },
  ];

  const reports = participantReports(outcomes, ['pl']);

  it('reports a failed participant with its reason and no numbers', () => {
    expect(reports['pamiec-overlay']).toEqual({ status: 'failed', reason: 'memory server exited' });
  });

  it('compares each participant with every program outside OMC that ran, and with no failed one', () => {
    expect(Object.keys(reports['omc-w']?.rivals ?? {})).toEqual(['reverie-default', 'reverie-no-forget']);
    expect(Object.keys(reports['reverie-default']?.rivals ?? {})).toEqual(['reverie-no-forget']);
  });

  it('scores the eval split only, per set', () => {
    expect(reports['omc-w']?.sets?.pl?.queries).toBe(2);
    expect(reports['omc-w']?.sets?.pl?.mrr8).toBe(1);
  });

  it('computes the net gain and the paired difference against each rival', () => {
    // OMC answers both questions, reverie-default one: a gain of 1 on hit@3 and on hit@8.
    const against = reports['omc-w']?.rivals?.['reverie-default'];
    expect(against?.netByLanguage).toEqual({ pl: { hit3: 1, hit8: 1 } });
    expect(against?.combinedNet).toEqual({ hit3: 1, hit8: 1 });
    // Two scenarios: q001 gives the rival a gap of 0, q002 a gap of 1. Each counts once.
    expect(against?.mrr8?.meanDiff).toBe(0.5);
    expect(against?.mrr8?.scenarios).toBe(2);
  });

  it('reports no private numbers without a private set', () => {
    expect(reports['omc-w']?.privateSet).toBeNull();
    expect(reports['omc-w']?.rivals?.['reverie-default']?.privateNet).toBeNull();
  });

  it('keeps the text and the answers out of the report', () => {
    expect(JSON.stringify(reports)).not.toContain('SECRET');
  });
});

describe('participantReports net gain by language', () => {
  // reverie-default answers the pl question at rank 5 and the eval-pl question at rank 1; OMC-W answers none of them.
  const RANK_FIVE = ['one', 'two', 'three', 'four', 'SECRET-ANSWER'];
  const outcomes: ParticipantOutcome[] = [
    {
      name: 'omc-w',
      omc: true,
      status: 'ran',
      sets: new Map([
        ['pl', [judgement('eval', 'SECRET-ANSWER', RANK_FIVE)]],
        ['eval-pl', [judgement('eval', 'SECRET-ANSWER', HIT)]],
      ]),
    },
    {
      name: 'reverie-default',
      omc: false,
      status: 'ran',
      sets: new Map([
        ['pl', [judgement('eval', 'SECRET-ANSWER', MISS)]],
        ['eval-pl', [judgement('eval', 'SECRET-ANSWER', MISS)]],
      ]),
    },
  ];
  const reports = participantReports(outcomes, ['pl', 'eval-pl']);

  it('counts the public set and the eval set of a language together', () => {
    // hit@3: one gain (the eval-pl question); hit@8: two gains, the rank-5 question among them.
    expect(reports['omc-w']?.rivals?.['reverie-default']?.netByLanguage).toEqual({ pl: { hit3: 1, hit8: 2 } });
  });

  it('leaves the eval set out of the combined figures, which are the memory-compare sets only', () => {
    // Only the pl question counts: no gain at hit@3, and the rank-5 question is the one gain at hit@8.
    expect(reports['omc-w']?.rivals?.['reverie-default']?.combinedNet).toEqual({ hit3: 0, hit8: 1 });
    expect(reports['omc-w']?.combinedEval?.queries).toBe(1);
  });
});

describe('participantReports leaks and rivals', () => {
  const RANK_ONE = ['SECRET-ANSWER'];
  const outcomes: ParticipantOutcome[] = [
    {
      name: 'omc-w',
      omc: true,
      status: 'ran',
      sets: new Map([
        [
          'pl',
          [
            judgement('eval', 'SECRET-ANSWER', RANK_ONE),
            // A tune question that returns the entry to hide: it must still count as a leak.
            { ...judgement('tune', 'SECRET-ANSWER', MISS), mustHide: 'leak', leaksBeforeFuse: 2 },
          ],
        ],
      ]),
    },
    { name: 'reverie-default', omc: false, status: 'ran', sets: new Map([['pl', [judgement('eval', 'SECRET-ANSWER', MISS)]]]) },
    { name: 'reverie-no-forget', omc: false, status: 'ran', sets: new Map([['pl', [judgement('eval', 'SECRET-ANSWER', HIT)]]]) },
  ];
  const reports = participantReports(outcomes, ['pl']);

  it('counts the leaks of the tune questions too', () => {
    expect(reports['omc-w']?.mustHideLeaks).toBe(2);
  });

  it('compares OMC with each rival, not with the best one only', () => {
    expect(Object.keys(reports['omc-w']?.rivals ?? {})).toEqual(['reverie-default', 'reverie-no-forget']);
    // Both answer the one question: no gain either way.
    expect(reports['omc-w']?.rivals?.['reverie-no-forget']?.combinedNet).toEqual({ hit3: 0, hit8: 0 });
  });

  it('states that the false-answer condition is not decided for a program outside OMC', () => {
    expect(reports['reverie-default']?.falseAnswersNote).toContain('Not decided');
    expect(reports['omc-w']?.falseAnswersNote).toBeNull();
  });
});

describe('participantReports gated false answers', () => {
  /** A no-answer question whose ranking holds the given texts, with the gate verdict of its lists before the fuse. */
  const noAnswer = (ranking: ResultItem[], gateBPassBeforeFuse: boolean | undefined): Judgement => ({
    ...judgement('eval', 'SECRET-ANSWER', []),
    kind: 'no-answer',
    ranking,
    gateBPassBeforeFuse,
  });
  const returned = (gateBPass?: boolean): ResultItem => ({
    key: 'text:SECRET-TEXT',
    entryId: null,
    text: 'SECRET-TEXT',
    gateBPass,
  });
  const outcomes: ParticipantOutcome[] = [
    {
      name: 'reverie-default',
      omc: false,
      status: 'ran',
      sets: new Map([
        [
          'pl',
          [noAnswer([returned(true)], true), noAnswer([returned(false)], false), noAnswer([], false)],
        ],
      ]),
    },
    {
      name: 'reverie-no-forget',
      omc: false,
      status: 'ran',
      sets: new Map([['pl', [noAnswer([returned(true)], true), noAnswer([returned()], undefined)]]]),
    },
  ];
  const reports = participantReports(outcomes, ['pl']);

  it('counts the no-answer questions with a text the threshold let through, apart from all of them', () => {
    // Two of three questions return a text; only the first of those texts passed the threshold.
    expect(reports['reverie-default']?.sets?.pl?.falseAnswers).toEqual({ count: 2, total: 3, rate: 2 / 3 });
    expect(reports['reverie-default']?.sets?.pl?.falseAnswersGated).toEqual({ count: 1, total: 3, rate: 1 / 3 });
    expect(reports['reverie-default']?.falseAnswersNote).toBeNull();
  });

  it('gives no gated count, and says so, when a returned text carries no gate flag', () => {
    expect(reports['reverie-no-forget']?.sets?.pl?.falseAnswersGated).toBeNull();
    expect(reports['reverie-no-forget']?.falseAnswersNote).toContain('Not decided');
  });
});

describe('checkScenarios', () => {
  const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'memory-compare');

  /** A memory-compare set of the given questions, each as [id, kind, split]. */
  const setOf = (language: string, questions: [string, CompareKind, Split][]): CompareDataset => ({
    language,
    entries: [],
    queries: questions.map(([id, kind, split]) => ({ id, project: 'p', lang: language, text: 't', kind, expected: [], split })),
  });
  /** The set with one question changed by the given fields. */
  const withQuery = (set: CompareDataset, id: string, fields: Partial<CompareQuery>): CompareDataset => ({
    ...set,
    queries: set.queries.map(query => (query.id === id ? { ...query, ...fields } : query)),
  });
  const agreeing = [
    setOf('pl', [
      ['pl-q001', 'other-words', 'eval'],
      ['pl-q002', 'no-answer', 'tune'],
    ]),
    setOf('en', [
      ['en-q001', 'other-words', 'eval'],
      ['en-q002', 'no-answer', 'tune'],
    ]),
  ];

  it('accepts sets that hold the same scenarios', () => {
    expect(() => checkScenarios(agreeing)).not.toThrow();
  });

  it('accepts the nine public sets as they are in the fixtures', () => {
    const sets = ['pl', 'en', 'de', 'es', 'tr', 'ar', 'ja', 'zh', 'ko'].map(lang =>
      readDatasetFile(join(FIXTURE_DIR, `${lang}.json`), `public set ${lang}`),
    );
    expect(() => checkScenarios(sets)).not.toThrow();
  });

  it('refuses a kind that differs between the languages of one scenario, and names the scenario only', () => {
    const sets = [agreeing[0], setOf('en', [['en-q001', 'other-project', 'eval'], ['en-q002', 'no-answer', 'tune']])];
    expect(messageOf(() => checkScenarios(sets))).toBe('scenario q001: its languages disagree on kind or split');
  });

  it('refuses a split that differs between the languages of one scenario', () => {
    const sets = [agreeing[0], setOf('en', [['en-q001', 'other-words', 'eval'], ['en-q002', 'no-answer', 'eval']])];
    expect(messageOf(() => checkScenarios(sets))).toBe('scenario q002: its languages disagree on kind or split');
  });

  it('refuses a scenario that a language lacks', () => {
    const sets = [agreeing[0], setOf('en', [['en-q001', 'other-words', 'eval']])];
    expect(messageOf(() => checkScenarios(sets))).toBe('scenario q002: is missing in a language');
  });

  it('refuses a question id that does not name the language of its set', () => {
    const sets = [agreeing[0], setOf('en', [['pl-q001', 'other-words', 'eval'], ['en-q002', 'no-answer', 'tune']])];
    expect(messageOf(() => checkScenarios(sets))).toBe('public set en: a question id must be <language>-q<number>');
  });

  it('refuses two questions of one scenario in one language, which would count it twice', () => {
    const sets = [
      setOf('pl', [
        ['pl-q001', 'other-words', 'eval'],
        ['pl-q001', 'other-words', 'eval'],
      ]),
      setOf('en', [['en-q001', 'other-words', 'eval']]),
    ];
    expect(messageOf(() => checkScenarios(sets))).toBe('scenario q001: holds two questions in pl');
  });

  it('refuses a mustHide entry whose number differs between the languages of one scenario', () => {
    const sets = [
      withQuery(agreeing[0], 'pl-q001', { mustHide: 'pl-e001' }),
      withQuery(agreeing[1], 'en-q001', { mustHide: 'en-e002' }),
    ];
    expect(messageOf(() => checkScenarios(sets))).toBe('scenario q001: its languages disagree on the mustHide entry');
  });

  it('refuses an answer that one language of a scenario has and another lacks', () => {
    const sets = [withQuery(agreeing[0], 'pl-q001', { answer: 'PL answer text' }), agreeing[1]];
    expect(messageOf(() => checkScenarios(sets))).toBe('scenario q001: its languages disagree on having an answer');
  });

  it('refuses an asOf date that one language of a scenario has and another lacks', () => {
    const sets = [withQuery(agreeing[0], 'pl-q001', { asOf: '2026-12-01' }), agreeing[1]];
    expect(messageOf(() => checkScenarios(sets))).toBe('scenario q001: its languages disagree on asOf');
  });

  it('accepts answer texts that differ between the languages of one scenario', () => {
    const sets = [
      withQuery(agreeing[0], 'pl-q001', { answer: 'PL answer text' }),
      withQuery(agreeing[1], 'en-q001', { answer: 'EN answer text' }),
    ];
    expect(() => checkScenarios(sets)).not.toThrow();
  });
});

describe('participantReports keeps the eval sets out of the decision measure', () => {
  const outcomes: ParticipantOutcome[] = [
    {
      name: 'omc-w',
      omc: true,
      status: 'ran',
      sets: new Map([
        ['pl', [judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'q001')]],
        ['eval-pl', [judgement('eval', 'SECRET-ANSWER', MISS, undefined, 'q001')]],
      ]),
    },
    {
      name: 'reverie-default',
      omc: false,
      status: 'ran',
      sets: new Map([
        ['pl', [judgement('eval', 'SECRET-ANSWER', MISS, undefined, 'q001')]],
        ['eval-pl', [judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'q001')]],
      ]),
    },
  ];
  const reports = participantReports(outcomes, ['pl', 'eval-pl']);
  const against = reports['omc-w']?.rivals?.['reverie-default'];

  it('scores the decision on the memory-compare set alone', () => {
    // Counted with the eval set, the two versions of the scenario would cancel to a gap of zero.
    expect(against?.mrr8?.meanDiff).toBe(1);
    expect(against?.mrr8?.scenarios).toBe(1);
    expect(against?.combinedNet).toEqual({ hit3: 1, hit8: 1 });
  });

  it('keeps the eval set as a control in the language', () => {
    expect(against?.netByLanguage).toEqual({ pl: { hit3: 0, hit8: 0 } });
  });
});

describe('participantReports gives the private set its own MRR@8', () => {
  const outcomes: ParticipantOutcome[] = [
    {
      name: 'omc-w',
      omc: true,
      status: 'ran',
      sets: new Map([
        ['pl', [judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'q001')]],
        [
          'private',
          [judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'p1'), judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'p2')],
        ],
      ]),
    },
    {
      name: 'reverie-default',
      omc: false,
      status: 'ran',
      sets: new Map([
        ['pl', [judgement('eval', 'SECRET-ANSWER', MISS, undefined, 'q001')]],
        [
          'private',
          [judgement('eval', 'SECRET-ANSWER', MISS, undefined, 'p1'), judgement('eval', 'SECRET-ANSWER', HIT, undefined, 'p2')],
        ],
      ]),
    },
  ];
  const reports = participantReports(outcomes, ['pl']);
  const against = reports['omc-w']?.rivals?.['reverie-default'];

  it('pairs the private questions one by one, with an interval', () => {
    // Per question the gaps are 1 and 0: the mean is 0.5, and the resampled means span 0 to 1.
    expect(against?.privateMrr8?.meanDiff).toBe(0.5);
    expect(against?.privateMrr8?.lower95).toBe(0);
    expect(against?.privateMrr8?.upper95).toBe(1);
  });

  it('keeps the private texts out of the report', () => {
    expect(JSON.stringify(reports)).not.toContain('SECRET');
  });
});

describe('participantReports with asOf questions and search time', () => {
  const search: SearchTiming = { samples: 20, median: 12.5, p95: 30.1, scopeErrors: false, hits: 1, reason: null };
  const outcomes: ParticipantOutcome[] = [
    {
      name: 'omc-l',
      omc: true,
      status: 'ran',
      search,
      sets: new Map([
        [
          'pl',
          [
            judgement('eval', 'SECRET-ANSWER', HIT),
            judgement('eval', 'SECRET-ANSWER', MISS, '2026-01-02'),
            judgement('eval', 'SECRET-ANSWER', HIT, '2026-01-03'),
          ],
        ],
      ]),
    },
  ];
  const reports = participantReports(outcomes, ['pl']);

  it('leaves the asOf questions out of the combined eval set', () => {
    expect(reports['omc-l']?.combinedEval?.queries).toBe(1);
  });

  it('reports the asOf questions apart', () => {
    expect(reports['omc-l']?.changedAsOf?.queries).toBe(2);
    expect(reports['omc-l']?.changedAsOf?.hit8.count).toBe(1);
  });

  it('passes the search time of each participant through', () => {
    expect(reports['omc-l']?.search1000).toEqual(search);
  });

  it('reports no search time for a participant that was not measured', () => {
    const failed = participantReports([{ name: 'omc-w', omc: true, status: 'failed', reason: 'query vector missing' }], []);
    expect(failed['omc-w']).toEqual({ status: 'failed', reason: 'query vector missing' });
  });
});
