import { describe, expect, it } from 'vitest';
import { tokensOf } from '../memory-index.js';
import {
  rankMemory,
  searchTokens,
  type MemoryRankCandidate,
  type MemoryRankQuery,
} from '../memory-rank.js';

const TODAY = '2026-12-31';

function query(text: string, patch: Partial<MemoryRankQuery> = {}): MemoryRankQuery {
  return { text, project: 'port-booking', today: TODAY, ...patch };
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

describe('searchTokens', () => {
  it('splits text the same way as the memory index', () => {
    for (const text of ['Rezerwacja terminu, v2.0', 'Łóżko 予約確認 预订规则 حجزت', 'Booking-rules_2026']) {
      expect(searchTokens(text)).toEqual(tokensOf(text));
    }
  });
});

describe('rankMemory matches inflections and typos', () => {
  const rows: Array<[string, string, string, string[], string[]]> = [
    ['Polish inflection', 'rezerwacje', 'Rezerwacja terminu', [], ['rezerwacje']],
    ['Polish diacritics', 'łóżko', 'Łóżko w pokoju', ['lozko'], []],
    ['German inflection', 'Buchungen', 'Buchung der Zimmer', [], ['buchungen']],
    ['German typo', 'Buchunng', 'Buchung der Zimmer', [], ['buchunng']],
    ['Spanish inflection', 'reservas', 'Reserva de mesa', [], ['reservas']],
    ['English typo', 'bookking', 'Booking rules', [], ['bookking']],
    ['Turkish inflection', 'rezervasyonlar', 'Rezervasyon kuralları', [], ['rezervasyonlar']],
    ['Arabic inflection', 'حجز', 'حجزت الغرفة', [], ['حجز']],
    ['Japanese', '予約', '予約確認', ['予', '予約', '約'], []],
    ['Chinese', '预订', '预订规则', ['预', '预订', '订'], []],
  ];

  it.each(rows)('%s', (_label, text, title, words, fragments) => {
    const hits = rankMemory(query(text), [entry({ id: 'e', title })]);
    expect(hits).toHaveLength(1);
    expect(hits[0].candidate.id).toBe('e');
    expect(hits[0].reason).toEqual({ words, fragments, meaning: null });
  });
});

describe('rankMemory returns nothing for weak or empty matches', () => {
  it('returns nothing for an empty query', () => {
    expect(rankMemory(query(''), [entry({ id: 'e', title: 'Rezerwacja' })])).toEqual([]);
  });

  it('returns nothing when no candidate shares a word or a fragment', () => {
    const candidate = entry({ id: 'e', title: 'Rezerwacja terminu', body: 'Zupełnie inny temat' });
    expect(rankMemory(query('kwiaty'), [candidate])).toEqual([]);
  });

  it('returns nothing for an empty candidate list', () => {
    expect(rankMemory(query('rezerwacja'), [])).toEqual([]);
  });

  it('never makes a hit from the vector meaning alone', () => {
    const candidate = entry({ id: 'e', title: 'Termin', meaning: 0.99 });
    expect(rankMemory(query('rezerwacja'), [candidate])).toEqual([]);
  });

  it('reports the meaning of a hit that matches words', () => {
    const candidate = entry({ id: 'e', title: 'Rezerwacja', meaning: 0.9 });
    expect(rankMemory(query('rezerwacja'), [candidate])[0].reason.meaning).toBe(0.9);
  });
});

describe('rankMemory weights fields', () => {
  it('scores a title above an alias, a tag and the body', () => {
    const hits = rankMemory(query('rezerwacja'), [
      entry({ id: 'body', title: 'Termin', body: 'rezerwacja' }),
      entry({ id: 'tag', title: 'Termin', tags: ['rezerwacja'] }),
      entry({ id: 'alias', title: 'Termin', aliases: ['rezerwacja'] }),
      entry({ id: 'title', title: 'Rezerwacja' }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['title', 'alias', 'tag', 'body']);
    expect(hits.map(hit => hit.score)).toEqual([1, 0.75, 0.5, 0.125]);
  });
});

describe('rankMemory decay', () => {
  it('does not lower the score of an old decision', () => {
    const hits = rankMemory(query('deploy'), [
      entry({ id: 'old', kind: 'wiki', created: '2020-01-01', title: 'Deploy' }),
      entry({ id: 'new', kind: 'wiki', created: '2026-12-01', title: 'Deploy' }),
    ]);
    expect(hits.map(hit => hit.score)).toEqual([1, 1]);
  });

  it.each(['note', 'notepad'] as const)('lowers the score of an old working %s', kind => {
    const hits = rankMemory(query('deploy'), [entry({ id: 'n', kind, created: '2026-06-30', title: 'Deploy' })]);
    // 2026-06-30 is 184 days before 2026-12-31.
    expect(hits[0].score).toBeCloseTo(0.5 ** (184 / 90));
  });
});

describe('rankMemory lifecycle', () => {
  const candidates = [
    entry({ id: 'old', title: 'Deploy', body: 'Deploy na serwerze', created: '2026-01-10', replacedOn: '2026-03-01' }),
    entry({ id: 'new', title: 'Deploy', body: 'Deploy w chmurze', created: '2026-03-01' }),
    entry({ id: 'gone', title: 'Deploy', body: 'Deploy wycofany', created: '2026-01-10', withdrawn: true }),
  ];

  it('returns only the replacing entry without a date', () => {
    expect(rankMemory(query('deploy'), candidates).map(hit => hit.candidate.id)).toEqual(['new']);
  });

  it('returns the replaced entry for a date before its replacement', () => {
    expect(rankMemory(query('deploy', { asOf: '2026-02-01' }), candidates).map(hit => hit.candidate.id)).toEqual(['old']);
  });

  it('returns the replacing entry for a date after the replacement', () => {
    expect(rankMemory(query('deploy', { asOf: '2026-04-01' }), candidates).map(hit => hit.candidate.id)).toEqual(['new']);
  });

  it('never returns a withdrawn entry, even for a date', () => {
    const hits = rankMemory(query('deploy', { asOf: '2026-02-01' }), candidates);
    expect(hits.map(hit => hit.candidate.id)).not.toContain('gone');
  });

  it('drops a decision past its end date, unless asked for a date within it', () => {
    const ended = [entry({ id: 'ended', title: 'Deploy', created: '2026-01-10', validUntil: '2026-06-01' })];
    expect(rankMemory(query('deploy'), ended)).toEqual([]);
    expect(rankMemory(query('deploy', { asOf: '2026-05-01' }), ended).map(hit => hit.candidate.id)).toEqual(['ended']);
  });

  it('keeps a replaced entry until the day its replacement takes effect', () => {
    const planned = [
      entry({ id: 'old', title: 'Deploy', created: '2026-01-10', replacedOn: '2027-01-15' }),
      entry({ id: 'new', title: 'Deploy', created: '2027-01-15' }),
    ];
    expect(rankMemory(query('deploy'), planned).map(hit => hit.candidate.id)).toEqual(['old']);
    expect(rankMemory(query('deploy', { asOf: '2027-02-01' }), planned).map(hit => hit.candidate.id)).toEqual(['new']);
  });
});

describe('rankMemory groups and projects', () => {
  it('orders groups: project, team, global, other, session', () => {
    const hits = rankMemory(query('deploy'), [
      entry({ id: 's', kind: 'session', title: 'Deploy' }),
      entry({ id: 'o', project: 'bakery', title: 'Deploy' }),
      entry({ id: 'g', project: null, scope: 'global', title: 'Deploy' }),
      entry({ id: 't', scope: 'team', title: 'Deploy' }),
      entry({ id: 'p', title: 'Deploy' }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['p', 't', 'g', 'o', 's']);
    expect(hits.map(hit => hit.group)).toEqual(['project', 'team', 'global', 'other', 'session']);
  });

  it('keeps at most two hits from other projects', () => {
    const hits = rankMemory(query('deploy'), [
      entry({ id: 'cur', title: 'Deploy' }),
      entry({ id: 'b1', project: 'bakery', title: 'Deploy' }),
      entry({ id: 'b2', project: 'bakery', title: 'Deploy' }),
      entry({ id: 'b3', project: 'bakery', title: 'Deploy' }),
      entry({ id: 'b4', project: 'bakery', body: 'deploy' }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['cur', 'b1', 'b2']);
  });

  it('needs a higher word share for another project', () => {
    const hits = rankMemory(query('alfa beta'), [
      entry({ id: 'cur', title: 'Alfa' }),
      entry({ id: 'other', project: 'bakery', body: 'beta' }),
      entry({ id: 'filler', title: 'Zupelnie inny temat' }),
    ]);
    // Each word is in one entry, so each weighs the same: a share of 0.5 passes the project threshold only.
    expect(hits.map(hit => hit.candidate.id)).toEqual(['cur']);
  });
});

describe('rankMemory duplicates', () => {
  it('shows a shared text once, from the wiki', () => {
    const text = 'Używamy PostgreSQL 16 w produkcji.';
    const hits = rankMemory(query('postgresql'), [
      entry({ id: 'c', kind: 'claude', title: 'Notatka', body: text }),
      entry({ id: 'w', kind: 'wiki', title: 'Baza', body: text }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['w']);
  });

  it('keeps the current project copy over a wiki copy from another project', () => {
    const text = 'Używamy PostgreSQL 16 w produkcji.';
    const hits = rankMemory(query('postgresql'), [
      entry({ id: 'c', kind: 'claude', title: 'Notatka', body: text }),
      entry({ id: 'w', kind: 'wiki', project: 'bakery', title: 'Baza', body: text }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['c']);
    expect(hits[0].group).toBe('project');
  });
});

describe('rankMemory admits by word share and rarity', () => {
  it('finds a body-only fragment, ranked below a title match', () => {
    const hits = rankMemory(query('rezerwacje'), [
      entry({ id: 'body', title: 'Termin', body: 'Rezerwacja terminu' }),
      entry({ id: 'title', title: 'Rezerwacja terminu' }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['title', 'body']);
    expect(hits[1].reason).toEqual({ words: [], fragments: ['rezerwacje'], meaning: null });
  });

  it('finds an entry by its one rare title word in a long question', () => {
    const fillers = Array.from({ length: 9 }, (_, i) =>
      entry({ id: `f${i}`, title: 'Rezerwacja terminu dla gościa' }),
    );
    const hits = rankMemory(query('Jak zarezerwować termin dla gościa z Niemiec na przyszły tydzień?'), [
      entry({ id: 'rare', title: 'Niemiec' }),
      ...fillers,
    ]);
    expect(hits[0].candidate.id).toBe('rare');
  });

  it('does not admit an entry by a common word alone', () => {
    const common = Array.from({ length: 8 }, (_, i) => entry({ id: `c${i}`, title: 'Notes', body: 'the notes' }));
    const hits = rankMemory(query('the deployment'), [
      entry({ id: 'rare', title: 'Deployment' }),
      entry({ id: 'the', title: 'Notes', body: 'the notes' }),
      ...common,
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['rare']);
  });

  it('returns nothing for a single letter', () => {
    expect(rankMemory(query('w'), [entry({ id: 'e', title: 'Rezerwacja w porcie' })])).toEqual([]);
  });

  it('does not match a short word inside another word', () => {
    expect(rankMemory(query('what is the'), [entry({ id: 'e', title: 'Other settings' })])).toEqual([]);
  });
});

describe('rankMemory speed', () => {
  it('ranks 5000 entries of about 2 KB within the budget', () => {
    const vocabulary = Array.from({ length: 500 }, (_, i) => `slowo${i}`);
    const candidates = Array.from({ length: 5000 }, (_, i) =>
      entry({
        id: `e${i}`,
        title: `Temat ${i}`,
        body: Array.from({ length: 250 }, (_, j) => vocabulary[(i * 31 + j * 17) % vocabulary.length]).join(' '),
      }),
    );
    const started = Date.now();
    const hits = rankMemory(query('slowo7 slowo42 temat 17'), candidates);
    const elapsed = Date.now() - started;
    expect(hits.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(2000);
  });
});
