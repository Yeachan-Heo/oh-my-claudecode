/**
 * Merging of memory results: order in windows of score, newest day first inside a window, the same order whatever the input order,
 * copies of one decision shown once, hidden states, labels, approvals and the limits. The inputs are invented and no file is read.
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_OTHER_PROJECT_RESULTS,
  type MemoryCandidate,
  type MemoryGroup,
  mergeMemoryResults,
  PROJECT_ADVANTAGE,
  WINDOW_SHARE,
} from '../merge-results.js';

function candidate(overrides: Partial<MemoryCandidate> & Pick<MemoryCandidate, 'id'>): MemoryCandidate {
  return {
    project: 'alpha',
    source: 'wiki',
    branch: null,
    title: `Title of ${overrides.id}`,
    date: '2026-01-10',
    origin: 'owner',
    state: 'active',
    sha256: `sha-${overrides.id}`,
    ...overrides,
  };
}

function ids(results: readonly { id: string }[]): string[] {
  return results.map(result => result.id);
}

/** Every order of the items, so that a test can show the result does not depend on the input order. */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));
}

describe('mergeMemoryResults', () => {
  it('keeps a window of results whose scores are within WINDOW_SHARE of the best, newest day first inside it', () => {
    const items = [
      candidate({ id: 'best.md', date: '2026-01-01', score: 1 }),
      candidate({ id: 'close.md', date: '2026-03-01', score: 0.9 }),
      candidate({ id: 'behind.md', date: '2026-02-01', score: 0.8 }),
    ];
    expect(WINDOW_SHARE).toBe(0.85);

    for (const order of permutations(items)) {
      expect(ids(mergeMemoryResults([{ scope: 'project', entries: order }], 10))).toEqual(['close.md', 'best.md', 'behind.md']);
    }
  });

  it('gives the same order for the same results whatever the order of the groups and the entries', () => {
    const own = [candidate({ id: 'a.md', score: 0.5 }), candidate({ id: 'b.md', score: 0.7 })];
    const library = [candidate({ id: 'g.md', project: 'global', score: 0.9 })];
    const groupsA: MemoryGroup[] = [{ scope: 'project', entries: own }, { scope: 'global', entries: library }];
    const groupsB: MemoryGroup[] = [{ scope: 'global', entries: library }, { scope: 'project', entries: [...own].reverse() }];

    // The library entry (0.9) is alone in the first window: the own entries (0.525 and 0.735 with the advantage) are below 0.765.
    expect(ids(mergeMemoryResults(groupsA, 10))).toEqual(['g.md', 'b.md', 'a.md']);
    expect(ids(mergeMemoryResults(groupsB, 10))).toEqual(['g.md', 'b.md', 'a.md']);
  });

  it('breaks an exact tie by the identifier, whatever the input order', () => {
    const items = [candidate({ id: 'y.md', score: 0.5 }), candidate({ id: 'x.md', score: 0.5 })];

    for (const order of permutations(items)) {
      expect(ids(mergeMemoryResults([{ scope: 'project', entries: order }], 10))).toEqual(['x.md', 'y.md']);
    }
  });

  it('puts a day that is not known after the dated ones in a window', () => {
    const items = [
      candidate({ id: 'undated.md', date: '', score: 0.5 }),
      candidate({ id: 'old.md', date: '2026-01-01', score: 0.5 }),
      candidate({ id: 'new.md', date: '2026-02-01', score: 0.5 }),
    ];

    expect(ids(mergeMemoryResults([{ scope: 'project', entries: items }], 10))).toEqual(['new.md', 'old.md', 'undated.md']);
  });

  it('puts the words of the search before an entry that only the similarity admitted, whatever their scores', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [
          candidate({ id: 'meaning.md', date: '2026-03-01', score: 1, byWords: false }),
          candidate({ id: 'words.md', date: '2026-01-01', score: 0.3, byWords: true }),
        ],
      },
    ];

    expect(ids(mergeMemoryResults(groups, 10))).toEqual(['words.md', 'meaning.md']);
  });

  it('gives the own project a small advantage in its score', () => {
    expect(PROJECT_ADVANTAGE).toBeGreaterThan(1);
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'own.md', score: 0.88 })] },
      { scope: 'global', entries: [candidate({ id: 'library.md', project: 'global', score: 0.9 })] },
    ];

    // The own score 0.88 is below the library's 0.9; the advantage lifts it to 0.924, so it comes first. Both share one window and date.
    expect(ids(mergeMemoryResults(groups, 10))).toEqual(['own.md', 'library.md']);
  });

  it('puts the library entry in the first three when five weaker project entries match', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [1, 2, 3, 4, 5].map(n => candidate({ id: `project-${n}.md`, date: '2026-03-01', score: 0.5 })),
      },
      { scope: 'global', entries: [candidate({ id: 'library.md', project: 'global', date: '2025-01-01', score: 1 })] },
    ];

    expect(ids(mergeMemoryResults(groups, 10)).slice(0, 3)).toContain('library.md');
    expect(ids(mergeMemoryResults(groups, 10))[0]).toBe('library.md');
  });

  it('shows the main wiki copy of a decision and hides the branch copy, whatever the input order', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [
          candidate({ id: 'pricing.md', branch: 'feature-x', sha256: 'branch-text' }),
          candidate({ id: 'pricing.md', sha256: 'main-text' }),
        ],
      },
    ];

    const results = mergeMemoryResults(groups, 10);

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ id: 'pricing.md', branch: null, label: 'project', sha256: 'main-text' });
  });

  it('labels a different entry of a branch wiki with its branch', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [candidate({ id: 'pricing.md' }), candidate({ id: 'shipping.md', branch: 'feature-x' })],
      },
    ];

    const results = mergeMemoryResults(groups, 10);

    expect(results.map(result => [result.id, result.label])).toEqual([
      ['pricing.md', 'project'],
      ['shipping.md', 'branch:feature-x'],
    ]);
  });

  it('hides a Claude note that was replaced and keeps the wiki page that replaced it', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [
          candidate({ id: 'user_role.md', source: 'native', origin: 'agent', state: 'replaced', sha256: 'old-text' }),
          candidate({ id: 'decision.md', sha256: 'new-text' }),
        ],
      },
    ];

    expect(ids(mergeMemoryResults(groups, 10))).toEqual(['decision.md']);
  });

  it('shows a Claude note once, from the wiki, when both hold the same content', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [
          candidate({ id: 'user_role.md', source: 'native', origin: 'agent', sha256: 'same-text' }),
          candidate({ id: 'decision.md', sha256: 'same-text' }),
        ],
      },
    ];

    const results = mergeMemoryResults(groups, 10);

    expect(results.map(result => [result.id, result.label])).toEqual([['decision.md', 'project']]);
  });

  it('shows a Claude note that is not replaced, with its own label', () => {
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'user_role.md', source: 'native', origin: 'agent' })] },
    ];

    expect(mergeMemoryResults(groups, 10)).toMatchObject([
      { id: 'user_role.md', label: 'claude-notes', scope: 'project' },
    ]);
  });

  it('keeps a Claude note and a wiki page that share a file name, since they are different stores', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [
          candidate({ id: 'notes.md', source: 'native', origin: 'agent', sha256: 'native-text' }),
          candidate({ id: 'notes.md', sha256: 'wiki-text' }),
        ],
      },
    ];

    expect(mergeMemoryResults(groups, 10).map(result => [result.source, result.sha256])).toEqual([
      ['native', 'native-text'],
      ['wiki', 'wiki-text'],
    ]);
  });

  it('hides superseded and withdrawn entries', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [
          candidate({ id: 'old.md', state: 'superseded' }),
          candidate({ id: 'gone.md', state: 'withdrawn' }),
          candidate({ id: 'current.md' }),
        ],
      },
    ];

    expect(ids(mergeMemoryResults(groups, 10))).toEqual(['current.md']);
  });

  it('never shows an entry whose state this version does not know, and it hides the copies of its text', () => {
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'future.md', state: 'unknown', sha256: 'same' })] },
      { scope: 'team', entries: [candidate({ id: 'copy.md', source: 'team', origin: 'team', sha256: 'same' })] },
    ];

    expect(mergeMemoryResults(groups, 10)).toEqual([]);
  });

  it.each(['superseded', 'withdrawn'] as const)(
    'hides a %s decision whose copies sit in a branch and in the team',
    state => {
      const groups: MemoryGroup[] = [
        {
          scope: 'project',
          entries: [
            candidate({ id: 'pricing.md', state, sha256: 'old-text' }),
            candidate({ id: 'pricing.md', branch: 'feature-x', sha256: 'old-text' }),
          ],
        },
        { scope: 'team', entries: [candidate({ id: 'pricing.md', source: 'team', origin: 'team', sha256: 'old-text' })] },
      ];

      expect(mergeMemoryResults(groups, 10)).toEqual([]);
    },
  );

  it('hides a branch copy of a superseded decision and shows the active main page', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [
          candidate({ id: 'pricing.md', sha256: 'new-text' }),
          candidate({ id: 'pricing.md', branch: 'feature-x', state: 'superseded', sha256: 'old-text' }),
        ],
      },
    ];

    expect(mergeMemoryResults(groups, 10).map(result => [result.id, result.label, result.sha256])).toEqual([
      ['pricing.md', 'project', 'new-text'],
    ]);
  });

  it('shows a team wiki copy instead of a Claude note of this project with the same content', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [candidate({ id: 'user_role.md', source: 'native', origin: 'agent', sha256: 'same-text' })],
      },
      { scope: 'team', entries: [candidate({ id: 'decision.md', source: 'team', origin: 'team', sha256: 'same-text' })] },
    ];

    expect(mergeMemoryResults(groups, 10).map(result => [result.id, result.label])).toEqual([
      ['decision.md', 'team'],
    ]);
  });

  it('keeps a Claude note of this project over a wiki copy in another project with the same content', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [candidate({ id: 'user_role.md', source: 'native', origin: 'agent', sha256: 'same-text' })],
      },
      {
        scope: 'other-project',
        entries: [candidate({ id: 'decision.md', project: 'beta', sha256: 'same-text' })],
      },
    ];

    expect(mergeMemoryResults(groups, 10).map(result => [result.id, result.label])).toEqual([
      ['user_role.md', 'claude-notes'],
    ]);
  });

  it('keeps the own copy of a team or global entry with the same decision and content', () => {
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'pricing.md', sha256: 'same' })] },
      { scope: 'team', entries: [candidate({ id: 'pricing.md', source: 'team', origin: 'team', sha256: 'same' })] },
      { scope: 'global', entries: [candidate({ id: 'rules.md', project: 'global', sha256: 'rules' })] },
    ];

    expect(mergeMemoryResults(groups, 10).map(result => [result.id, result.scope])).toEqual([
      ['pricing.md', 'project'],
      ['rules.md', 'global'],
    ]);
  });

  it('keeps a team copy and a wiki page of this project with the same file name when their content differs', () => {
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'pricing.md', sha256: 'own-text' })] },
      { scope: 'team', entries: [candidate({ id: 'pricing.md', source: 'team', origin: 'team', sha256: 'team-text' })] },
    ];

    expect(mergeMemoryResults(groups, 10).map(result => [result.source, result.label, result.sha256])).toEqual([
      ['wiki', 'project', 'own-text'],
      ['team', 'team', 'team-text'],
    ]);
  });

  it('shows a team copy once when it has the same content as a wiki page of this project', () => {
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'pricing.md', sha256: 'same-text' })] },
      { scope: 'team', entries: [candidate({ id: 'copy.md', source: 'team', origin: 'team', sha256: 'same-text' })] },
    ];

    expect(mergeMemoryResults(groups, 10).map(result => [result.id, result.label])).toEqual([['pricing.md', 'project']]);
  });

  it('puts other projects and sessions after the words and the similarity, and shows at most two other projects by score', () => {
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'same.md', sha256: 'shared', score: 1 })] },
      {
        scope: 'other-project',
        entries: [
          candidate({ id: 'copy.md', project: 'beta', sha256: 'shared', score: 0.95 }),
          candidate({ id: 'one.md', project: 'beta', score: 0.6 }),
          candidate({ id: 'two.md', project: 'gamma', score: 0.9 }),
          candidate({ id: 'three.md', project: 'delta', score: 0.5 }),
        ],
      },
      { scope: 'session', entries: [candidate({ id: 'session-1', project: 'alpha', source: 'session', origin: 'session', score: 0.99 })] },
    ];

    const results = mergeMemoryResults(groups, 10);

    expect(MAX_OTHER_PROJECT_RESULTS).toBe(2);
    expect(results.map(result => [result.id, result.label])).toEqual([
      ['same.md', 'project'],
      ['two.md', 'project:gamma'],
      ['one.md', 'project:beta'],
      ['session-1', 'session'],
    ]);
  });

  it('cuts the first group when the limit is smaller than it', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [candidate({ id: 'a.md' }), candidate({ id: 'b.md' }), candidate({ id: 'c.md' })],
      },
      { scope: 'global', entries: [candidate({ id: 'global.md', project: 'global' })] },
    ];

    expect(ids(mergeMemoryResults(groups, 2))).toEqual(['a.md', 'b.md']);
  });

  it('returns nothing for a limit of zero', () => {
    const groups: MemoryGroup[] = [{ scope: 'project', entries: [candidate({ id: 'a.md' })] }];

    expect(mergeMemoryResults(groups, 0)).toEqual([]);
  });

  it('refuses a limit that is not a non-negative integer', () => {
    const groups: MemoryGroup[] = [{ scope: 'project', entries: [candidate({ id: 'a.md' })] }];

    expect(() => mergeMemoryResults(groups, -1)).toThrow(RangeError);
    expect(() => mergeMemoryResults(groups, 1.5)).toThrow(RangeError);
    expect(() => mergeMemoryResults(groups, Number.NaN)).toThrow(RangeError);
  });

  it('returns nothing for empty groups', () => {
    expect(mergeMemoryResults([], 5)).toEqual([]);
    expect(mergeMemoryResults([{ scope: 'project', entries: [] }], 5)).toEqual([]);
  });

  it('passes the approval state of each result through, and null or absent means no approval applies', () => {
    const groups: MemoryGroup[] = [
      {
        scope: 'project',
        entries: [
          candidate({ id: 'a.md', approved: false }),
          candidate({ id: 'b.md', approved: true }),
          candidate({ id: 'c.md', approved: null }),
          candidate({ id: 'd.md' }),
        ],
      },
    ];

    expect(mergeMemoryResults(groups, 10).map(result => [result.id, result.approved])).toEqual([
      ['a.md', false],
      ['b.md', true],
      ['c.md', null],
      ['d.md', undefined],
    ]);
  });
});
