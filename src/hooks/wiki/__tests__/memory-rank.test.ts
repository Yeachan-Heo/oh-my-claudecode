import { describe, expect, it } from 'vitest';
import { tokensOf } from '../memory-index.js';
import {
  rankMemory,
  searchTokens,
  type MemoryRankCandidate,
  type MemoryRankQuery,
} from '../memory-rank.js';

const TODAY = '2026-12-31';

/** A query without the memory switch, so a test of the new rules passes `{ memory: true }` in its patch. */
function query(text: string, patch: Partial<MemoryRankQuery> = {}): MemoryRankQuery {
  return { text, project: 'port-booking', today: TODAY, memory: false, ...patch };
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
    const texts = [
      'Rezerwacja terminu, v2.0',
      'Łóżko 予約確認 预订规则 حجزت',
      'Booking-rules_2026',
      'पर्यटन स्थल ที่ดี தமிழ்',
      'أحمد إلى שָׁלוֹם',
    ];
    for (const text of texts) {
      expect(searchTokens(text)).toEqual(tokensOf(text));
    }
  });

  it('keeps the marks of Devanagari, Thai and Tamil words, and drops the diacritics of Latin words', () => {
    expect(searchTokens('पर्यटन स्थल')).toEqual(['पर्यटन', 'स्थल']);
    expect(searchTokens('ที่ดี')).toEqual(['ที่ดี']);
    expect(searchTokens('தமிழ்')).toEqual(['தமிழ்']);
    expect(searchTokens('Łóżko')).toEqual(['lozko']);
  });

  it('drops the hamza and madda of Arabic letters and the points of Hebrew words', () => {
    expect(searchTokens('أحمد')).toEqual(['احمد']);
    expect(searchTokens('إلى')).toEqual(['الى']);
    expect(searchTokens('שָׁלוֹם')).toEqual(['שלום']);
  });
});

describe('rankMemory admits a vector alone only at meaningMin', () => {
  const release = entry({ id: 'release.md', title: 'Release plan', body: 'Gradual rollout through the gateway.' });

  it('admits an entry with no word match when its similarity reaches meaningMin, ordered by that similarity', () => {
    const hits = rankMemory(query('canary', { meaningMin: 0.5 }), [{ ...release, meaning: 0.94 }]);

    expect(hits.map(hit => hit.candidate.id)).toEqual(['release.md']);
    expect(hits[0].reason).toEqual({ words: [], fragments: [], meaning: 0.94 });
    expect(hits[0].score).toBeCloseTo(0.94, 10);
  });

  it('does not admit an entry whose similarity is below meaningMin', () => {
    const hits = rankMemory(query('canary', { meaningMin: 0.5 }), [{ ...release, meaning: 0.3 }]);

    expect(hits).toEqual([]);
  });

  it('never admits an entry by its similarity when no meaningMin is given', () => {
    const hits = rankMemory(query('canary'), [{ ...release, meaning: 1 }]);

    expect(hits).toEqual([]);
  });

  it('does not admit an entry with no similarity, even with a meaningMin', () => {
    const hits = rankMemory(query('canary', { meaningMin: 0.5 }), [release]);

    expect(hits).toEqual([]);
  });

  it('orders an entry admitted by its words before an entry the vector admits alone, whatever the similarity', () => {
    const wordsOnly = entry({ id: 'words.md', title: 'Deploy', body: 'Canary checklist.' });
    const hits = rankMemory(query('canary', { meaningMin: 0.5 }), [{ ...release, meaning: 0.99 }, wordsOnly]);

    expect(hits.map(hit => hit.candidate.id)).toEqual(['words.md', 'release.md']);
    expect(hits.map(hit => hit.byWords)).toEqual([true, false]);
  });

  it('orders two entries the vector admits alone by their similarity', () => {
    const hits = rankMemory(query('canary', { meaningMin: 0.5 }), [
      { ...release, id: 'far.md', meaning: 0.6 },
      { ...release, id: 'near.md', meaning: 0.9 },
    ]);

    expect(hits.map(hit => hit.candidate.id)).toEqual(['near.md', 'far.md']);
  });

  it('orders two entries the vector admits alone by their age, newer first at the same similarity', () => {
    const hits = rankMemory(query('canary', { meaningMin: 0.5 }), [
      entry({ id: 'old.md', kind: 'note', title: 'Release', created: '2026-06-30', meaning: 0.9 }),
      entry({ id: 'new.md', kind: 'note', title: 'Release', created: '2026-12-01', meaning: 0.9 }),
    ]);

    expect(hits.map(hit => hit.candidate.id)).toEqual(['new.md', 'old.md']);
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
    ['Japanese', '予約確認', '予約確認', ['予', '予約', '約', '約確', '確', '確認', '認'], []],
    ['Chinese', '预订规则', '预订规则', ['预', '预订', '订', '订规', '规', '规则', '则'], []],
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
    // 'beta' is in no entry of the project, so it weighs as an absent word. The other project's entry matches only
    // 'beta', so its share stays below its threshold, while the project's own entry matches 'alfa' and admits itself.
    expect(hits.map(hit => hit.candidate.id)).toEqual(['cur']);
  });
});

describe('rankMemory duplicates', () => {
  const text = 'Używamy PostgreSQL 16 w produkcji.';

  it('shows a Claude Code note and a wiki page with the same text once, as the wiki page', () => {
    const hits = rankMemory(query('postgresql'), [
      entry({ id: 'c', kind: 'claude', title: 'Notatka', body: text }),
      entry({ id: 'w', kind: 'wiki', title: 'Baza', body: text }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['w']);
    expect(hits[0].candidate.kind).toBe('wiki');
  });

  it('keeps the wiki page from another project, and drops the Claude Code note of the current project', () => {
    const hits = rankMemory(query('postgresql'), [
      entry({ id: 'c', kind: 'claude', title: 'Notatka', body: text }),
      entry({ id: 'w', kind: 'wiki', project: 'bakery', title: 'Baza', body: text }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['w']);
    expect(hits[0].group).toBe('other');
  });

  it('keeps two wiki pages with the same text', () => {
    const hits = rankMemory(query('postgresql'), [
      entry({ id: 'w2', kind: 'wiki', title: 'Baza', body: text }),
      entry({ id: 'w1', kind: 'wiki', title: 'Baza', body: text }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['w1', 'w2']);
  });

  it('keeps two Claude Code notes with the same text', () => {
    const hits = rankMemory(query('postgresql'), [
      entry({ id: 'c2', kind: 'claude', title: 'Notatka', body: text }),
      entry({ id: 'c1', kind: 'claude', title: 'Notatka', body: text }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['c1', 'c2']);
  });

  it('keeps a Claude Code note and a wiki page whose texts differ', () => {
    const hits = rankMemory(query('postgresql'), [
      entry({ id: 'c', kind: 'claude', title: 'Notatka', body: text }),
      entry({ id: 'w', kind: 'wiki', title: 'Baza', body: 'PostgreSQL 16 działa na dwóch serwerach.' }),
    ]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['c', 'w']);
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

  it.each(['w', 'я', 'α'])('returns nothing for the one-letter Latin, Cyrillic or Greek word %s', letter => {
    expect(rankMemory(query(letter), [entry({ id: 'e', title: 'Rezerwacja w porcie я α' })])).toEqual([]);
  });

  it('does not match a short word inside another word', () => {
    expect(rankMemory(query('what is the'), [entry({ id: 'e', title: 'Other settings' })])).toEqual([]);
  });
});

describe('rankMemory counts the words no entry has', () => {
  const deploy = entry({ id: 'deploy', title: 'Deploy', body: 'Deploy tylko w czwartek po 14:00' });

  it('does not admit an entry by a preposition that only its body has', () => {
    expect(rankMemory(query('Popraw literówkę po angielsku w README'), [deploy])).toEqual([]);
  });

  it('admits an entry by its title word in a question with words no entry has', () => {
    const hits = rankMemory(query('Kiedy robimy deploy na produkcji?'), [deploy]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['deploy']);
  });

  it('does not admit an entry by a question of single kana and ideographs', () => {
    const japanese = entry({ id: 'ja', title: '予約確認', body: '予約確認は前日までに行う' });
    expect(rankMemory(query('天気が良いので散歩に行きましょう'), [japanese])).toEqual([]);
  });

  it('admits an entry by a Japanese word of its title', () => {
    const japanese = entry({ id: 'ja', title: '予約確認', body: '予約確認は前日までに行う' });
    const hits = rankMemory(query('予約確認のルールを教えてください'), [japanese]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['ja']);
  });

  it('admits an entry by a Japanese title in which half of the characters are exact', () => {
    const japanese = entry({ id: 'ja', title: 'デプロイの時間帯', body: 'デプロイは木曜日の14時から16時までです。' });
    const hits = rankMemory(query('デプロイはいつ行われますか'), [japanese]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['ja']);
  });

  it('does not admit a Japanese title in which only two of its characters are exact', () => {
    const japanese = entry({ id: 'ja', title: 'デプロイの時間帯' });
    expect(rankMemory(query('デプ'), [japanese])).toEqual([]);
  });

  it('does not admit a short Japanese title by a particle and one word of it', () => {
    const japanese = entry({ id: 'ja', title: '予約の変更' });
    expect(rankMemory(query('ダッシュボードの変数を変更してください'), [japanese])).toEqual([]);
  });

  it('admits a short Japanese title by its words, when the question has them', () => {
    const japanese = entry({ id: 'ja', title: '予約の変更' });
    const hits = rankMemory(query('この予約の変更はできますか'), [japanese]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['ja']);
  });

  it('keeps the one-character letters of Hindi, so that a Hindi word is found', () => {
    const hits = rankMemory(query('सेवा'), [entry({ id: 'e', title: 'सेवा' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('matches a word with an article in front, either way round', () => {
    expect(rankMemory(query('مواعيد'), [entry({ id: 'e', title: 'المواعيد' })])).toHaveLength(1);
    expect(rankMemory(query('المواعيد'), [entry({ id: 'e', title: 'مواعيد' })])).toHaveLength(1);
  });

  it('matches a part of a German compound', () => {
    const hits = rankMemory(query('Fenster'), [entry({ id: 'e', title: 'Freigabefenster' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('does not let another project change the weights or the result of the own project', () => {
    const own = entry({ id: 'own', title: 'Deploy' });
    const foreign = entry({ id: 'foreign', project: 'bakery', title: 'Kubernetes Helm' });
    const asked = query('deploy kubernetes helm');
    const alone = rankMemory(asked, [own]);
    const withForeign = rankMemory(asked, [own, foreign]);
    expect(withForeign.map(hit => hit.candidate.id)).toEqual(['own']);
    expect(withForeign).toEqual(alone);
  });

  it('keeps a word hit of another project when entries the similarity alone admits are added', () => {
    const own = [1, 2, 3].map(n => entry({ id: `own${n}.md`, title: 'Obiad', body: 'zupa' }));
    const foreign = entry({ id: 'foreign.md', project: 'bakery', title: 'Cennik', body: 'kolor rower' });
    const vectorOnly = [1, 2].map(n => entry({ id: `vector${n}.md`, title: 'Wyjazd', meaning: 0.9 }));
    const asked = query('kolor rower zupa', { meaningMin: 0.5 });

    expect(rankMemory(asked, [...own, foreign]).map(hit => hit.candidate.id)).toEqual(['foreign.md']);
    // Three own entries hold 'zupa', so the other project's share is about 0.77, above its 0.75. The two added entries
    // match no query word, so they must not raise the weight of 'zupa' and push that share below 0.75.
    expect(rankMemory(asked, [...own, foreign, ...vectorOnly]).map(hit => hit.candidate.id)).toEqual([
      'vector1.md',
      'vector2.md',
      'foreign.md',
    ]);
  });
});

describe('rankMemory matches Arabic and Hebrew spellings with and without diacritics', () => {
  it.each([
    ['أحمد', 'احمد', 'احمد'],
    ['احمد', 'أحمد', 'احمد'],
    ['إلى', 'الى', 'الى'],
    ['الى', 'إلى', 'الى'],
    ['שָׁלוֹם', 'שלום', 'שלום'],
  ])('finds the title %s by the query %s', (title, text, folded) => {
    const hits = rankMemory(query(text), [entry({ id: 'e', title })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
    expect(hits[0].reason.words).toEqual([folded]);
  });
});

describe('rankMemory judges each alias and tag on its own', () => {
  const aliased = entry({ id: 'e', title: 'Rezerwacja terminu', aliases: ['booking', 'Buchung', 'réservation'] });
  const tagged = entry({ id: 'e', title: 'Rezerwacja terminu', tags: ['booking', 'Buchung', 'réservation'] });

  it.each([
    ['how does booking work', 'booking'],
    ['wie funktioniert die Buchung im Hotel', 'buchung'],
    ['comment fonctionne la réservation du port', 'reservation'],
  ])('admits the entry by one alias in a longer question: %s', (text, word) => {
    const hits = rankMemory(query(text), [aliased]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
    expect(hits[0].reason.words).toContain(word);
  });

  it.each([
    ['how does booking work', 'booking'],
    ['wie funktioniert die Buchung im Hotel', 'buchung'],
    ['comment fonctionne la réservation du port', 'reservation'],
  ])('admits the entry by one tag in a longer question: %s', (text, word) => {
    const hits = rankMemory(query(text), [tagged]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
    expect(hits[0].reason.words).toContain(word);
  });

  it('returns nothing for an unrelated question, with the same aliases and tags', () => {
    expect(rankMemory(query('what is the weather like today in Berlin'), [aliased, tagged])).toEqual([]);
  });
});

describe('rankMemory admits by title words', () => {
  it('admits an entry by a title whose preposition the question leaves out', () => {
    const hits = rankMemory(query('kiedy są wdrożenia'), [entry({ id: 'e', title: 'Wdrożenia w czwartki' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('admits an entry by its title when half of the title words are exact', () => {
    const hits = rankMemory(query('alfa zeta eta theta'), [entry({ id: 'e', title: 'Alfa beta' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('does not admit a four-word title of which only two common words are in the question', () => {
    const candidate = entry({ id: 'e', title: 'Przypomnienie wysłane dwa razy' });
    expect(rankMemory(query('Czy coś się dzieje dwa razy w tygodniu?'), [candidate])).toEqual([]);
  });

  it('admits a four-word title of which three words are in the question', () => {
    const candidate = entry({ id: 'e', title: 'Przypomnienie wysłane dwa razy' });
    const hits = rankMemory(query('Dlaczego ten efekt Reacta uruchamia się przypomnienie wysłane dwa?'), [candidate]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('does not admit an entry by a title in which a quarter of the words are exact', () => {
    expect(rankMemory(query('alfa zeta eta theta'), [entry({ id: 'e', title: 'Alfa beta gamma delta' })])).toEqual([]);
  });

  it('does not admit an entry by a title word matched only through a fragment', () => {
    expect(rankMemory(query('rezerwacje xyzabc qwerty'), [entry({ id: 'e', title: 'Rezerwacja terminu' })])).toEqual([]);
  });

  it('does not count the question words of a title against an entry, with the memory switch', () => {
    const hits = rankMemory(query('Jakie są ceny?', { memory: true }), [entry({ id: 'e', title: 'Jak liczymy ceny?' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('counts the question words of a title as before, without the memory switch', () => {
    expect(rankMemory(query('Jakie są ceny?'), [entry({ id: 'e', title: 'Jak liczymy ceny?' })])).toEqual([]);
  });

  it('does not count the question words of an English title against an entry, with the memory switch', () => {
    const hits = rankMemory(query('cancellations refund fee', { memory: true }), [entry({ id: 'e', title: 'How do we price cancellations?' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('keeps a query word of a title that is also a question word, and a title acronym', () => {
    const berth = rankMemory(
      query('cancellation fee for a yacht arriving late tomorrow morning', { memory: true }),
      [entry({ id: 'e', title: 'Cancellation fee for berth bookings' })],
    );
    expect(berth.map(hit => hit.candidate.id)).toEqual(['e']);
    const acronym = rankMemory(query('NA rollout quota', { memory: true }), [entry({ id: 'e', title: 'NA region' })]);
    expect(acronym.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('finds a note without a title through its body, not as a title', () => {
    const note = entry({ id: 'n', title: '', body: 'Deploy' });
    expect(rankMemory(query('deploy na produkcji'), [note])).toEqual([]);
    expect(rankMemory(query('deploy'), [note]).map(hit => hit.candidate.id)).toEqual(['n']);
  });
});

describe('rankMemory judges a CJK title by its characters in the question', () => {
  it('does not admit a Chinese title of which half is in a long command that does not hold it whole', () => {
    const chinese = entry({ id: 'zh', title: '密码重置' });
    const asked = query('请把这个表格组件里的筛选条件重置按钮改成图标，并补上单元测试');
    expect(rankMemory(asked, [chinese])).toEqual([]);
  });

  it('admits a Chinese title of which half is in a short question', () => {
    const hits = rankMemory(query('密码多久要改'), [entry({ id: 'zh', title: '密码重置' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['zh']);
  });

  it('admits a Chinese title that a long command holds whole', () => {
    const asked = query('请把这个表格组件里的筛选条件去掉，密码重置页面也改成图标，并补上单元测试');
    const hits = rankMemory(asked, [entry({ id: 'zh', title: '密码重置' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['zh']);
  });

  it('admits a Chinese title by half of its characters in a question of eleven different characters only', () => {
    const chinese = entry({ id: 'zh', title: '密码重置' });
    expect(rankMemory(query('密码一年内要换几次吗呢'), [chinese]).map(hit => hit.candidate.id)).toEqual(['zh']);
    expect(rankMemory(query('密码一年内要换几次吗呢啊'), [chinese])).toEqual([]);
  });

  it('admits a short Japanese title by half of its characters in a short question', () => {
    const hits = rankMemory(query('備品の一覧'), [entry({ id: 'ja', title: '備品の貸出' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['ja']);
  });

  it('does not admit a Korean title of which half is in a long command', () => {
    const korean = entry({ id: 'ko', title: '결제 변경' });
    const asked = query('대시보드 컴포넌트의 변수 이름을 변경하고 모든 사용처도 함께 수정해 주세요');
    expect(rankMemory(asked, [korean])).toEqual([]);
  });

  it('admits a Korean title by half of its characters in a short question', () => {
    const hits = rankMemory(query('결제는 언제 하나요'), [entry({ id: 'ko', title: '결제 변경' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['ko']);
  });

  it('applies the same rule to an alias and a tag', () => {
    const long = query('请把这个表格组件里的筛选条件重置按钮改成图标，并补上单元测试');
    expect(rankMemory(long, [entry({ id: 'alias', aliases: ['密码重置'] })])).toEqual([]);
    const hits = rankMemory(query('密码多久要改'), [entry({ id: 'tag', tags: ['密码重置'] })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['tag']);
  });
});

describe('rankMemory finds a CJK word that an entry holds whole', () => {
  it.each([
    ['認証', '認証設定を変更する'],
    ['배포', '배포를 중지한다'],
    ['部署', '星期四部署到生产环境'],
    ['인증서', '인증서를 갱신한다'],
    ['デプロイ', 'デプロイは木曜日のみ'],
    ['ログ', 'ログを確認する'],
  ])('finds %s in the body %s', (text, body) => {
    const hits = rankMemory(query(text), [entry({ id: 'e', title: 'Notes', body })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('finds a Korean word in a longer title', () => {
    const hits = rankMemory(query('배포'), [entry({ id: 'e', title: '배포 일정 안내 문서' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it.each([
    ['one character', '認', '認証設定を変更する'],
    ['the end of another word with a particle', '設定を', '予定を確認する'],
    ['a part of a longer katakana word', 'ログ', 'ログインを確認する'],
    ['a run of hiragana alone', 'API ですか', '明日ですか'],
    ['a common Korean verb ending', '변경을 합니다', '환경을 합니다'],
  ])('does not admit an entry by %s', (_label, text, body) => {
    expect(rankMemory(query(text), [entry({ id: 'e', title: 'Notes', body })])).toEqual([]);
  });
});

describe('rankMemory reads a Japanese question that opens with hiragana and a Korean one with a polite ending', () => {
  it.each([
    ['a long hiragana opening', 'ほんとうにたかくてこまる会費を支給できますか', 'ほんとうにたかいのか'],
    ['another hiragana opening', 'どうしてそんなにたかくて会費を支給できますか', 'どうしてそんなにたかいのか'],
  ])('admits the entry of a Japanese question with %s, not an entry with the same opening', (_label, text, opening) => {
    const foreign = entry({ id: 'foreign', title: 'Notes', body: opening });
    const hits = rankMemory(query(text, { memory: true }), [entry({ id: 'right', title: '会費の支払い' }), foreign]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['right']);
  });

  it('admits the entry of a Korean question whose verb ends in a polite form, not an entry with the same ending', () => {
    const right = entry({ id: 'right', title: 'Notes', body: '결제 변경 안내 문서' });
    const foreign = entry({ id: 'foreign', title: 'Notes', body: '서류 확인합니다' });
    expect(rankMemory(query('결제 변경합니다', { memory: true }), [right, foreign]).map(hit => hit.candidate.id)).toEqual(['right']);
  });

  it('admits the entry of a Korean question whose last verb ends in a polite form, not an entry with the same ending', () => {
    const right = entry({ id: 'right', title: 'Notes', body: '환불 절차 확인 문서' });
    const foreign = entry({ id: 'foreign', title: 'Notes', body: '서류 확인합니다' });
    expect(rankMemory(query('환불 절차 확인합니다', { memory: true }), [right, foreign]).map(hit => hit.candidate.id)).toEqual(['right']);
  });
});

describe('rankMemory does not admit an entry by the polite phrase of a question', () => {
  const rows: Array<[string, string, string, boolean]> = [
    ['a Japanese phrase after a Latin word, with the memory switch', 'READMEを確認してください', 'デプロイ前にログを確認してください', true],
    ['a Japanese phrase after a Latin word, without the memory switch', 'READMEを確認してください', 'デプロイ前にログを確認してください', false],
    ['a Korean ending 세요, with the memory switch', '배포 알려주세요', '회의록 위치를 알려주세요', true],
    ['a Korean ending 세요, without the memory switch', '배포 알려주세요', '회의록 위치를 알려주세요', false],
    ['a Korean ending 니까, with the memory switch', '알려줍니까', '회의록 위치를 알려줍니까', true],
    ['a Korean ending 니까, without the memory switch', '알려줍니까', '회의록 위치를 알려줍니까', false],
  ];
  it.each(rows)('%s', (_label, text, body, memory) => {
    expect(rankMemory(query(text, { memory }), [entry({ id: 'e', title: 'Notes', body })])).toEqual([]);
  });
});

describe('rankMemory admits an entry whose CJK title the query holds whole', () => {
  it.each([
    ['お金', 'お金'],
    ['おいしい料理', 'おいしい料理'],
    ['おいしい料理', 'おいしい料理の作り方を教えてください'],
    ['감사합니다', '감사합니다 문구는 어디에 넣나요'],
  ])('admits the title %s for the question %s, with the memory switch', (title, text) => {
    const hits = rankMemory(query(text, { memory: true }), [entry({ id: 'e', title, body: 'Zupełnie inny temat' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('admits a Korean title held whole that is too common to admit by its words', () => {
    // 감사 is in all four weighing entries, so its weight (about 1.14) stays under HEAD_WORD_MIN_WEIGHT: only the whole title admits.
    const others = [1, 2, 3].map(index => entry({ id: `o-${index}`, title: 'Notes', body: '감사' }));
    const hits = rankMemory(query('감사 문구는 어디에 넣나요', { memory: true }), [...others, entry({ id: 'e', title: '감사' })]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it.each(['お金', 'おいしい料理'])('admits the title %s as before, without the memory switch', title => {
    expect(rankMemory(query(title), [entry({ id: 'e', title, body: 'Zupełnie inny temat' })]).map(hit => hit.candidate.id)).toEqual(['e']);
  });
});

describe('rankMemory keeps the hits of the question as written when the memory switch drops a kana or an ending', () => {
  it('keeps a Japanese title that a question opening with hiragana holds', () => {
    const candidates = [entry({ id: 'e', title: 'ごみ出し' }), entry({ id: 'foreign', title: 'Notes', body: '予定を確認する' })];
    expect(rankMemory(query('ごみはいつ出せますか'), candidates).map(hit => hit.candidate.id)).toEqual(['e']);
    expect(rankMemory(query('ごみはいつ出せますか', { memory: true }), candidates).map(hit => hit.candidate.id)).toEqual(['e']);
  });

  it('keeps a Korean title that a question with a polite ending holds, and leaves out an entry with the same ending', () => {
    const candidates = [entry({ id: 'ko', title: '감사합니다' }), entry({ id: 'foreign', title: 'Notes', body: '서류 확인합니다' })];
    expect(rankMemory(query('감사합니다 문구는 어디에 넣나요', { memory: true }), candidates).map(hit => hit.candidate.id)).toEqual(['ko']);
  });
});

describe('rankMemory does not take a note for its category, which is its title', () => {
  it('admits a wiki page with a CJK title that the question holds whole, but not notes with the same category', () => {
    const notes = [1, 2, 3].map(index => entry({ id: `note-${index}`, kind: 'note', title: '部署', tags: ['部署'], body: 'Note text' }));
    const page = entry({ id: 'page', title: '部署' });
    const hits = rankMemory(query('部署異動の手続き', { memory: true }), [...notes, page]);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['page']);
  });
});

describe('rankMemory keeps the hits of the question as written apart by candidate', () => {
  it('does not admit a Claude Code note that has the id of a wiki page the question as written holds', () => {
    const page = entry({ id: 'x.md', title: '감사합니다' });
    const note = entry({ id: 'x.md', kind: 'claude', title: 'Notes', body: '서류' });
    const hits = rankMemory(query('감사합니다', { memory: true }), [page, note]);
    expect(hits.map(hit => hit.candidate.kind)).toEqual(['wiki']);
  });
});

describe('rankMemory returns nothing for an unrelated question', () => {
  const questions = [
    'what is the weather like today in Berlin',
    'jaka jest dzisiaj pogoda w Krakowie',
    '今日の天気はどうですか',
    'आज मौसम कैसा है',
  ];
  const words = ['deploy', 'czwartek', 'produkcja', 'rezerwacja', 'termin', 'port', 'baza', 'klucz', 'serwer', 'notatka'];

  function pool(size: number): MemoryRankCandidate[] {
    return Array.from({ length: size }, (_, i) =>
      entry({
        id: `e${i}`,
        title: `${words[i % words.length]} ${words[(i * 7) % words.length]}`,
        body: `${words[(i * 3) % words.length]} ${words[(i * 11) % words.length]} czwartek produkcja`,
      }),
    );
  }

  it('returns nothing with 1, 5 or 200 entries', () => {
    for (const size of [1, 5, 200]) {
      for (const question of questions) {
        expect(rankMemory(query(question), pool(size))).toEqual([]);
      }
    }
  });

  it('still finds the entry that a question names, with 1, 5 or 200 entries', () => {
    const target = entry({ id: 'niemiec', title: 'Niemiec' });
    for (const size of [1, 5, 200]) {
      const hits = rankMemory(query('Kto rezerwuje termin dla gościa z Niemiec?'), [...pool(size), target]);
      expect(hits.map(hit => hit.candidate.id)).toContain('niemiec');
    }
  });
});

describe('rankMemory speed', () => {
  it('ranks 5000 entries of about 2 KB within 10 seconds, with words no entry has', () => {
    // Five-letter words whose first letters cover the alphabet, so the fragment checks differ from word to word.
    const letters = 'abcdefghijklmnoprstuwz';
    const vocabulary = Array.from({ length: 500 }, (_, i) =>
      Array.from({ length: 5 }, (_, k) => letters[(i * (k + 3) + k * 7 + Math.floor(i / 23)) % letters.length])
        .join(''),
    );
    const candidates = Array.from({ length: 5000 }, (_, i) =>
      entry({
        id: `e${i}`,
        title: `Temat ${i}`,
        body: Array.from({ length: 250 }, (_, j) => vocabulary[(i * 31 + j * 17) % vocabulary.length]).join(' '),
      }),
    );
    const started = Date.now();
    const text = `${vocabulary[7]} ${vocabulary[42]} kiedy robimy zarezerwowac temat 17`;
    const hits = rankMemory(query(text), candidates);
    const elapsed = Date.now() - started;
    expect(hits.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(10_000);
  });

  it('ranks a 512-character question among 200 entries of about 2 KB within 4 seconds', () => {
    const candidates = Array.from({ length: 200 }, (_, i) =>
      entry({
        id: `e${i}`,
        title: `Temat ${i}`,
        body: Array.from({ length: 250 }, (_, j) => `w${(i * 31 + j * 17) % 500}`).join(' '),
      }),
    );
    const text = Array.from({ length: 128 }, (_, k) => `w${k * 5}`).join(' ').slice(0, 512);
    const started = Date.now();
    rankMemory(query(text), candidates);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe('rankMemory weighs the words by the corpus of the query', () => {
  // Three entries with "deploy" in the title; the question holds five words that no entry has.
  const deploys = [
    entry({ id: 'd1', title: 'Deploy runbook', body: 'Steps to ship the release.' }),
    entry({ id: 'd2', title: 'Deploy runbook', body: 'Steps to ship the hotfix.' }),
    entry({ id: 'd3', title: 'Deploy runbook', body: 'Steps to ship the patch.' }),
  ];
  const text = 'deploy zqxjvk plinthic fornax quillbrook wendrowic kazmierz';

  it('admits a title word that weighs at least HEAD_WORD_MIN_WEIGHT of the whole index, not of the three entries given', () => {
    // Of the three entries the word weighs 1.21; of thirty entries, with three that hold it, 1.68.
    expect(rankMemory(query(text), deploys)).toEqual([]);
    const corpus = { entries: 30, words: new Map([['deploy', 3]]) };
    expect(rankMemory(query(text, { corpus }), deploys).map(hit => hit.candidate.id)).toEqual(['d1', 'd2', 'd3']);
  });

  it('ranks the same as without the corpus when the corpus counts the entries given', () => {
    const corpus = { entries: 3, words: new Map([['deploy', 3]]) };
    const without = rankMemory(query('deploy'), deploys);
    expect(without).toHaveLength(3);
    const withCorpus = rankMemory(query('deploy', { corpus }), deploys);
    expect(withCorpus.map(hit => [hit.candidate.id, hit.score])).toEqual(without.map(hit => [hit.candidate.id, hit.score]));
  });

  it('does not admit an entry by a word that matches it only in another inflection', () => {
    // The index holds "deploys" in no entry, but the three entries hold it through a trigram fragment. Weighed by the entries
    // that hold it, it is under half of the question's weight (1.68 of 3.68), so it admits none of them alone.
    const corpus = { entries: 30, words: new Map<string, number>() };
    expect(rankMemory(query('deploys zqxjvk', { corpus }), deploys)).toEqual([]);
  });

  it('weighs a word that the index holds only in another inflection as the candidates that hold it', () => {
    // "deploys" is held by the candidates through a trigram fragment. Its weight is the same as if the index counted the
    // three entries for it, so the scores match that count exactly.
    const text = 'runbook deploys zqxjvk';
    const held = rankMemory(query(text, { corpus: { entries: 30, words: new Map([['runbook', 3]]) } }), deploys);
    const counted = rankMemory(
      query(text, { corpus: { entries: 30, words: new Map([['runbook', 3], ['deploys', 3]]) } }),
      deploys,
    );
    expect(held.map(hit => hit.candidate.id)).toEqual(['d1', 'd2', 'd3']);
    expect(held.map(hit => hit.score)).toEqual(counted.map(hit => hit.score));
  });

  it('weighs an exact word by its count in the whole index when that count is the larger', () => {
    // Twelve of thirty entries hold "deploy" and "runbook". The three candidates hold both too, and the index count governs.
    // Each word weighs w = 1 + ln(31 / 12) / ln(31), and the score is (2w * 8) / (8 * (2w + 2)) = w / (w + 1).
    const corpus = { entries: 30, words: new Map([['deploy', 12], ['runbook', 12]]) };
    const hits = rankMemory(query('deploy runbook zqxjvk', { corpus }), deploys);
    const weight = 1 + Math.log(31 / 12) / Math.log(31);
    expect(hits.map(hit => hit.candidate.id)).toEqual(['d1', 'd2', 'd3']);
    for (const hit of hits) expect(hit.score).toBeCloseTo(weight / (weight + 1), 12);
  });
});
