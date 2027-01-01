/**
 * Merging of memory results: order by group, labels, copies of one decision shown once, hidden states and the limits.
 * The inputs are invented and no file is read.
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_OTHER_PROJECT_RESULTS,
  type MemoryCandidate,
  type MemoryGroup,
  mergeMemoryResults,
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

describe('mergeMemoryResults', () => {
  it('puts the own project before global, other-project and session results, whatever their dates', () => {
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'own.md', date: '2025-01-01' })] },
      { scope: 'team', entries: [candidate({ id: 'team.md', project: 'alpha', source: 'team', origin: 'team', date: '2026-03-01' })] },
      { scope: 'global', entries: [candidate({ id: 'global.md', project: 'global', date: '2026-03-02' })] },
      { scope: 'other-project', entries: [candidate({ id: 'foreign.md', project: 'beta', date: '2026-03-03' })] },
      {
        scope: 'session',
        entries: [candidate({ id: 'session-1', project: 'alpha', source: 'session', origin: 'session' })],
      },
    ];

    const results = mergeMemoryResults(groups, 10);

    expect(results.map(result => result.scope)).toEqual(['project', 'team', 'global', 'other-project', 'session']);
    expect(ids(results)).toEqual(['own.md', 'team.md', 'global.md', 'foreign.md', 'session-1']);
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

  it('shows at most two other-project results and does not let a hidden duplicate use a slot', () => {
    const groups: MemoryGroup[] = [
      { scope: 'project', entries: [candidate({ id: 'same.md', sha256: 'shared' })] },
      {
        scope: 'other-project',
        entries: [
          candidate({ id: 'copy.md', project: 'beta', sha256: 'shared' }),
          candidate({ id: 'one.md', project: 'beta' }),
          candidate({ id: 'two.md', project: 'gamma' }),
          candidate({ id: 'three.md', project: 'delta' }),
        ],
      },
    ];

    const results = mergeMemoryResults(groups, 10);

    expect(MAX_OTHER_PROJECT_RESULTS).toBe(2);
    expect(results.map(result => [result.id, result.label])).toEqual([
      ['same.md', 'project'],
      ['one.md', 'project:beta'],
      ['two.md', 'project:gamma'],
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
});
