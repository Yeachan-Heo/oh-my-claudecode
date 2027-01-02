import { describe, expect, it } from 'vitest';
import {
  containsAnswer,
  fuse,
  hitFlags,
  identifyEntry,
  leaksIn,
  type Judgement,
  mulberry32,
  netGain,
  pairedBootstrap,
  reciprocalRanks,
  type ResultItem,
  scenarioMrrDiff,
  scenarioOf,
  summarize,
} from './metrics.js';

/** A returned text whose entry id is known: the key is the entry id, so fuse treats it as one entry. */
function item(entryId: string | null, text: string): ResultItem {
  return { key: entryId ?? `text:${text}`, entryId, text };
}

/** A filler item for rank counting: one text that never contains an answer and maps to no entry. */
function filler(index: number): ResultItem {
  return item(null, `filler ${index}`);
}

function judged(overrides: Partial<Judgement> & Pick<Judgement, 'kind' | 'ranking'>): Judgement {
  return {
    scenario: 'q001',
    split: 'eval',
    answer: undefined,
    expected: [],
    mustHide: undefined,
    supersedes: undefined,
    ...overrides,
  };
}

describe('containsAnswer', () => {
  it('compares after NFC normalization and is case-sensitive', () => {
    expect(containsAnswer('Cafe\u0301 opens at 6', 'Café')).toBe(true);
    expect(containsAnswer('cafe opens at 6', 'Cafe')).toBe(false);
  });
});

describe('identifyEntry', () => {
  const entries = [
    { id: 'a', title: 'Deploy', body: 'Use the blue cluster.' },
    { id: 'b', title: 'Deploy steps', body: 'Run the script twice.' },
  ];

  it('picks the entry whose longest matching title or body is in the text', () => {
    expect(identifyEntry('Deploy steps. Run the script twice.', entries)).toBe('b');
    expect(identifyEntry('Deploy. Use the blue cluster.', entries)).toBe('a');
  });

  it('returns null when no title or body is in the text', () => {
    expect(identifyEntry('unrelated text', entries)).toBeNull();
  });
});

describe('fuse', () => {
  it('keeps the order of one list and counts a repeated item once', () => {
    const list = [item('a', 'a'), item('b', 'b'), item('a', 'a'), item('c', 'c')];
    expect(fuse([list]).map(entry => entry.key)).toEqual(['a', 'b', 'c']);
  });

  it('adds the shares 1 / (60 + rank) over lists: z = 1/61 + 1/63 > x = 1/61 > y = 1/62', () => {
    const first = [item('x', 'x'), item('y', 'y'), item('z', 'z')];
    const second = [item('z', 'z')];
    expect(fuse([first, second]).map(entry => entry.key)).toEqual(['z', 'x', 'y']);
  });

  it('cuts the fused list to eight items', () => {
    const list = Array.from({ length: 10 }, (_, index) => item(`e${index}`, `e${index}`));
    expect(fuse([list])).toHaveLength(8);
  });
});

describe('fuse keeps the text of the best position and counts leaks before the cut', () => {
  it('keeps the text from the best position of an entry', () => {
    const first = [item('x', 'x'), item('a', 'a in the second place')];
    const second = [item('a', 'a in the first place')];
    const top = fuse([first, second]).find(entry => entry.key === 'a');
    expect(top?.text).toBe('a in the first place');
  });

  it('counts the texts of the mustHide entry in every list, and the fused cut drops the entry', () => {
    const answers = Array.from({ length: 8 }, (_, index) => item(`a${index}`, `answer ${index}`));
    const lists = [[item('hid', 'secret')], answers, answers];
    expect(leaksIn(lists, 'hid')).toBe(1);
    expect(fuse(lists).map(entry => entry.entryId)).not.toContain('hid');
  });

  it('counts no leak without a mustHide entry', () => {
    expect(leaksIn([[item('a', 'a')]], undefined)).toBe(0);
  });
});

describe('summarize', () => {
  // Hand-counted: the answerable questions are rank 2, rank 8 and a miss; the mean reciprocal rank is (1/2 + 1/8 + 0) / 3.
  const fillers = Array.from({ length: 7 }, (_, index) => filler(index));
  const judgements: Judgement[] = [
    judged({ kind: 'other-words', answer: 'A', ranking: [item(null, 'no'), item('e1', 'has A')] }),
    judged({ kind: 'cross-language', answer: 'B', ranking: [...fillers, item('e2', 'B here')] }),
    judged({ kind: 'inflection-typo', answer: 'C', ranking: [] }),
    judged({ kind: 'no-answer', ranking: [] }),
    judged({ kind: 'no-answer', ranking: [item('e3', 'anything')] }),
    judged({
      kind: 'changed-decision',
      expected: ['new'],
      supersedes: 'old',
      ranking: [item('old', 'old'), item('new', 'new')],
    }),
    judged({
      kind: 'changed-decision',
      expected: ['new'],
      supersedes: 'old',
      ranking: [item('new', 'new'), item('old', 'old')],
    }),
    judged({ kind: 'other-project', answer: 'H', mustHide: 'hid', ranking: [item('hid', 'H'), item('x', 'x')] }),
  ];

  const summary = summarize(judgements);

  it('computes mean reciprocal rank at eight over answerable questions', () => {
    expect(summary.mrr8).toBeCloseTo((0.5 + 0.125 + 0) / 3, 12);
  });

  it('counts hits at three and at eight', () => {
    expect(summary.hit3).toEqual({ count: 1, total: 3, rate: 1 / 3 });
    expect(summary.hit8).toEqual({ count: 2, total: 3, rate: 2 / 3 });
  });

  it('counts hits per kind', () => {
    expect(summary.byKind['other-words']).toEqual({ count: 1, total: 1, rate: 1 });
    expect(summary.byKind['inflection-typo']).toEqual({ count: 0, total: 1, rate: 0 });
  });

  it('counts no-answer questions that returned any item', () => {
    expect(summary.falseAnswers).toEqual({ count: 1, total: 2, rate: 0.5 });
  });

  it('counts returned items of a mustHide entry', () => {
    expect(summary.mustHideLeaks).toBe(1);
  });

  it('counts a changed decision as fresh only when the newer entry ranks above the older one', () => {
    expect(summary.freshness).toEqual({ count: 1, total: 2, rate: 0.5 });
  });

  it('counts a mustHide leak that fuse cut, when the judgement carries it', () => {
    const cut = judged({ kind: 'other-project', answer: 'H', mustHide: 'hid', ranking: [], leaksBeforeFuse: 1 });
    expect(summarize([cut]).mustHideLeaks).toBe(1);
  });

  it('gives null rates and zero counts for an empty list', () => {
    const empty = summarize([]);
    expect(empty.mrr8).toBeNull();
    expect(empty.hit8).toEqual({ count: 0, total: 0, rate: null });
    expect(empty.mustHideLeaks).toBe(0);
  });
});

describe('reciprocalRanks and hitFlags', () => {
  const js = [
    judged({ kind: 'other-words', answer: 'A', ranking: [item(null, 'A')] }),
    judged({ kind: 'other-words', answer: 'A', ranking: [] }),
  ];

  it('give one value per answerable question', () => {
    expect(reciprocalRanks(js)).toEqual([1, 0]);
    expect(hitFlags(js, 3)).toEqual([true, false]);
  });

  it('is a miss when the entry is ranked but its text lacks the answer', () => {
    const judgement = judged({ kind: 'other-words', answer: 'A', expected: ['e1'], ranking: [item('e1', 'entry e1, no answer')] });
    expect(reciprocalRanks([judgement])).toEqual([0]);
    expect(hitFlags([judgement], 8)).toEqual([false]);
  });
});

describe('mulberry32', () => {
  it('gives the pinned first values of the bootstrap seed', () => {
    const next = mulberry32(20261231);
    expect([next(), next(), next()]).toEqual([0.35256305104121566, 0.4703899398446083, 0.15913242287933826]);
  });
});

describe('scenarioOf', () => {
  it('gives the number that the language versions of one question share', () => {
    expect(scenarioOf('pl-q001')).toBe('q001');
    expect(scenarioOf('en-q001')).toBe('q001');
    expect(scenarioOf('ko-q090')).toBe('q090');
  });

  it('keeps an id of another form as a scenario of its own', () => {
    expect(scenarioOf('entry-7')).toBe('entry-7');
  });
});

describe('scenarioMrrDiff', () => {
  /** A judged answerable question of a scenario, answered at rank 1 or not at all. */
  const answered = (scenario: string): Judgement =>
    judged({ kind: 'other-words', answer: 'A', scenario, ranking: [item('e1', 'has A')] });
  const missed = (scenario: string): Judgement =>
    judged({ kind: 'other-words', answer: 'A', scenario, ranking: [item(null, 'no')] });

  it('gives nine identical versions of every scenario the interval of one version', () => {
    const one = [answered('s1'), missed('s2'), answered('s3')];
    const other = [missed('s1'), missed('s2'), answered('s3')];
    const nine = (list: Judgement[]): Judgement[] => list.flatMap(judgement => Array.from({ length: 9 }, () => judgement));
    expect(scenarioMrrDiff(nine(one), nine(other))).toEqual(scenarioMrrDiff(one, other));
    expect(scenarioMrrDiff(one, other)?.scenarios).toBe(3);
  });

  it('gives a scenario in two languages the weight of a scenario in nine', () => {
    // Scenario x, in two languages, is answered by a and missed by b; scenario y, in nine, is answered by both.
    // Each scenario counts once: (1 + 0) / 2, not the question mean (2 + 0) / 11.
    const x2a = [answered('x'), answered('x')];
    const x2b = [missed('x'), missed('x')];
    const y9 = Array.from({ length: 9 }, () => answered('y'));
    const diff = scenarioMrrDiff([...x2a, ...y9], [...x2b, ...y9]);
    expect(diff?.meanDiff).toBe(0.5);
    expect(diff?.scenarios).toBe(2);
  });

  it('refuses two participants judged on other questions', () => {
    expect(() => scenarioMrrDiff([answered('s1')], [answered('s2')])).toThrow('the participants were judged on other questions');
  });

  it('is null without answerable questions', () => {
    expect(scenarioMrrDiff([], [])).toBeNull();
  });
});

describe('pairedBootstrap', () => {
  it('gives zero for identical samples', () => {
    expect(pairedBootstrap([0.5, 1, 0], [0.5, 1, 0])).toEqual({ meanDiff: 0, lower95: 0, upper95: 0 });
  });

  it('gives the constant difference for a constant shift', () => {
    const result = pairedBootstrap([0.6, 0.6, 0.6, 0.6], [0.5, 0.5, 0.5, 0.5], 7, 200);
    expect(result?.meanDiff).toBeCloseTo(0.1, 12);
    expect(result?.lower95).toBeCloseTo(0.1, 12);
    expect(result?.upper95).toBeCloseTo(0.1, 12);
  });

  it('gives the same result for the same seed', () => {
    const a = [1, 0, 0.5, 1, 0];
    const b = [0, 0, 1, 1, 0.5];
    expect(pairedBootstrap(a, b)).toEqual(pairedBootstrap(a, b));
  });

  it('resamples with replacement: for [1, 0] against [0, 0] the bounds are 0 and 1', () => {
    expect(pairedBootstrap([1, 0], [0, 0])).toEqual({ meanDiff: 0.5, lower95: 0, upper95: 1 });
  });

  it('is null without questions', () => {
    expect(pairedBootstrap([], [])).toBeNull();
  });
});

describe('netGain', () => {
  it('counts questions one side gains on minus the other side', () => {
    expect(netGain([true, true, false, false], [true, false, true, false])).toBe(0);
    expect(netGain([true, true], [false, false])).toBe(2);
    expect(netGain([false], [true])).toBe(-1);
  });
});
