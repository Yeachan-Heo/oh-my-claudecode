import { describe, expect, it } from 'vitest';
import { rankMemory, type MemoryRankCandidate, type MemoryRankQuery } from '../memory-rank.js';

const TODAY = '2026-12-31';

function query(text: string): MemoryRankQuery {
  return { text, project: 'port-booking', today: TODAY };
}

function entry(patch: Partial<MemoryRankCandidate> & Pick<MemoryRankCandidate, 'id'>): MemoryRankCandidate {
  return {
    project: 'port-booking',
    scope: 'project',
    kind: 'wiki',
    title: '',
    aliases: [],
    tags: [],
    body: '',
    created: '2026-01-10',
    ...patch,
  };
}

describe('a type tag is a filter, not a word of the entry', () => {
  const typed = (type: string, tags: string[] = [`type:${type}`]) => entry({
    id: `${type}.md`,
    title: 'Cancellation charge',
    body: 'Charged on the first day.',
    tags,
  });

  it.each(['user', 'feedback', 'project', 'reference'])('does not find an entry by the word %s of its type tag', (type) => {
    expect(rankMemory(query(type), [typed(type)])).toEqual([]);
  });

  it('still finds the entry by its other words when it has a type tag', () => {
    const hits = rankMemory(query('cancellation'), [typed('project', ['type:project', 'billing'])]);

    expect(hits.map(hit => hit.candidate.id)).toEqual(['project.md']);
  });

  it('still finds an entry by a plain tag, also when that tag is a type word', () => {
    const hits = rankMemory(query('billing'), [typed('project', ['type:project', 'billing'])]);

    expect(hits.map(hit => hit.candidate.id)).toEqual(['project.md']);
    expect(rankMemory(query('project'), [entry({ id: 'plain.md', title: 'Cancellation charge', tags: ['project'] })]))
      .toHaveLength(1);
  });
});
