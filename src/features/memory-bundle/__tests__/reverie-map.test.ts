import { describe, expect, it, vi } from 'vitest';

import { serializePage, titleToSlug } from '../../../hooks/wiki/storage.js';
import type { WikiPage } from '../../../hooks/wiki/types.js';
import { normalizedDigest } from '../imported.js';
import {
  type ReverieEntity,
  type ReverieEpisode,
  type ReverieFact,
  type ReverieSnapshot,
  stableKey,
} from '../reverie-db.js';
import { mapReverieSnapshot, type ReverieMapping } from '../reverie-map.js';

const FACT_TIME = '2026-12-30T08:00:00.000Z';
const EPISODE_TIME = '2026-12-31T10:15:00.000Z';
const ENTITY_TIME = '2026-12-01T00:00:00.000Z';

function emptySnapshot(): ReverieSnapshot {
  return {
    schemaVersion: 5,
    facts: [],
    episodes: [],
    entities: [],
    mentions: [],
    edges: [],
    legacyLinks: [],
    supersessions: [],
    chains: { broken: [], cycles: [] },
    omitted: { vectors: 0, groups: 0, counters: 0, clock: 0, sessions: 0 },
    skipped: [],
    notes: [],
    absent: [],
    deletedEntries: 'not-recorded',
  };
}

function fact(overrides: Partial<ReverieFact> & { id: string }): ReverieFact {
  const { id } = overrides;
  return {
    key: `key-${id}`,
    content: `Fact ${id}`,
    contentHash: `hash-${id}`,
    subtype: null,
    source: null,
    confidence: null,
    validFrom: FACT_TIME,
    createdAt: FACT_TIME,
    accessedAt: null,
    supersededBy: null,
    tags: [],
    ...overrides,
  };
}

function episode(overrides: Partial<ReverieEpisode> & { id: string }): ReverieEpisode {
  const { id } = overrides;
  return {
    key: `key-${id}`,
    situation: null,
    action: null,
    outcome: null,
    preemptive: null,
    contentHash: `hash-${id}`,
    createdAt: EPISODE_TIME,
    accessedAt: null,
    tags: [],
    ...overrides,
  };
}

function entity(overrides: Partial<ReverieEntity> & { id: string }): ReverieEntity {
  return {
    name: 'Entity',
    entityType: 'tool',
    createdAt: ENTITY_TIME,
    ...overrides,
  };
}

function pageOf(mapping: ReverieMapping, id: string): WikiPage {
  const page = mapping.pages.find((item) => item.frontmatter.imported_from?.id === id);
  if (page === undefined) throw new Error(`no page for ${id}`);
  return page;
}

function journalOf(mapping: ReverieMapping, key: string) {
  const entry = mapping.journal.find((item) => item.key === key);
  if (entry === undefined) throw new Error(`no journal entry for ${key}`);
  return entry;
}

describe('mapReverieSnapshot', () => {
  it('maps a fact field by field and keeps the source confidence as a number', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [
        fact({
          id: 'f-0001abcd',
          content: 'Prefer pnpm over npm in this repo',
          subtype: 'feedback',
          source: 'session-2026-12-30',
          confidence: 0.9,
          accessedAt: '2027-01-01T09:00:00.000Z',
          tags: ['tooling', 'tooling'],
        }),
      ],
    });

    const page = pageOf(mapping, 'f-0001abcd');
    expect(page.frontmatter.title).toBe('Prefer pnpm over npm in this repo 0001abcd');
    expect(page.content).toBe('Prefer pnpm over npm in this repo');
    expect(page.frontmatter.tags).toEqual(['tooling', 'type:feedback']);
    expect(page.frontmatter.created).toBe(FACT_TIME);
    expect(page.frontmatter.updated).toBe(FACT_TIME);
    expect(page.frontmatter.valid_from).toBe(FACT_TIME);
    expect(page.frontmatter.confidence).toBe('high');
    expect(page.frontmatter.origin).toBe('imported');
    expect(page.frontmatter.category).toBe('reference');
    expect(page.frontmatter.imported_from).toMatchObject({
      system: 'reverie',
      id: 'f-0001abcd',
      layer: 'fact',
      subtype: 'feedback',
      created_at: FACT_TIME,
      valid_from: FACT_TIME,
      source: 'session-2026-12-30',
      confidence: 0.9,
      source_digest: expect.any(String),
      page_digest: expect.any(String),
    });
    expect(page.frontmatter.imported_from).not.toHaveProperty('superseded_by');
    expect(journalOf(mapping, 'key-f-0001abcd')).toEqual({
      key: 'key-f-0001abcd',
      sourceDigest: page.frontmatter.imported_from?.source_digest,
      page: page.filename,
      accessedAt: '2027-01-01T09:00:00.000Z',
    });
    expect(mapping.omitted).toContainEqual({
      table: 'facts',
      id: 'f-0001abcd',
      field: 'content_hash',
      reason: expect.any(String),
    });
  });

  it('writes the episode parts as sections and leaves out empty ones', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      episodes: [
        episode({
          id: 'e-0002beef',
          situation: 'Build failed on CI',
          action: 'Pinned the toolchain',
          outcome: 'Green after one retry',
          preemptive: null,
          tags: ['ci'],
        }),
        episode({ id: 'e-0003beef', situation: '', action: '   ', outcome: 'Done', preemptive: null }),
      ],
    });

    const full = pageOf(mapping, 'e-0002beef');
    expect(full.content).toBe(
      '## Situation\n\nBuild failed on CI\n\n## Action\n\nPinned the toolchain\n\n## Outcome\n\nGreen after one retry',
    );
    expect(full.frontmatter.tags).toEqual(['ci', 'type:episode']);
    expect(full.frontmatter.title.endsWith(' 0002beef')).toBe(true);
    expect(full.frontmatter.imported_from?.layer).toBe('episode');

    expect(pageOf(mapping, 'e-0003beef').content).toBe('## Outcome\n\nDone');
  });

  it('cuts a title after 60 characters and closes it with the id tail', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-0001abcd', content: 'a'.repeat(70) })],
    });

    expect(pageOf(mapping, 'f-0001abcd').frontmatter.title).toBe(`${'a'.repeat(60)} 0001abcd`);
  });

  it('keeps Chinese text in the title and names the page with titleToSlug', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-cjk00001', content: '知识库导入测试内容第一段' })],
    });

    const page = pageOf(mapping, 'f-cjk00001');
    expect(page.frontmatter.title).toBe('知识库导入测试内容第一段 cjk00001');
    expect(page.filename).toBe(titleToSlug(`${page.frontmatter.title} ${'key-f-cjk00001'.slice(0, 12)}`));
    expect(page.filename.endsWith('.md')).toBe(true);
  });

  it('tells apart two titles with the same first 60 characters and the same id tail by the key digest', () => {
    const content = 'Same opening words '.repeat(4);
    const head = Array.from(content).slice(0, 60).join('').trimEnd();
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [
        fact({ id: 'a-00000001', key: `${'a'.repeat(12)}1`, content }),
        fact({ id: 'b-00000001', key: `${'b'.repeat(12)}2`, content }),
      ],
    });

    expect(pageOf(mapping, 'a-00000001').frontmatter.title).toBe(`${head} 00000001`);
    expect(pageOf(mapping, 'b-00000001').frontmatter.title).toBe(`${head} 00000001`);
    expect(pageOf(mapping, 'a-00000001').filename).toBe(titleToSlug(`${head} 00000001 ${'a'.repeat(12)}`));
    expect(pageOf(mapping, 'b-00000001').filename).toBe(titleToSlug(`${head} 00000001 ${'b'.repeat(12)}`));
  });

  it('names a fact page the same way whether or not another page has the same title', () => {
    const content = 'Same opening words';
    const alone = pageOf(
      mapReverieSnapshot({
        ...emptySnapshot(),
        facts: [fact({ id: 'a-00000001', key: `${'a'.repeat(12)}1`, content })],
      }),
      'a-00000001',
    );
    const beside = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [
        fact({ id: 'a-00000001', key: `${'a'.repeat(12)}1`, content }),
        fact({ id: 'b-00000001', key: `${'b'.repeat(12)}2`, content }),
      ],
    });

    expect(pageOf(beside, 'a-00000001').filename).toBe(alone.filename);
    expect(serializePage(pageOf(beside, 'a-00000001'))).toBe(serializePage(alone));
  });

  it('gives two entities with one name and different types separate pages', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      entities: [
        entity({ id: 'n-1', name: 'Redis', entityType: 'tool' }),
        entity({ id: 'n-2', name: 'Redis', entityType: 'project' }),
      ],
    });

    const tool = pageOf(mapping, 'n-1');
    const project = pageOf(mapping, 'n-2');
    expect(tool.frontmatter.title).toBe('Redis');
    expect(project.frontmatter.title).toBe('Redis');
    expect(tool.filename).not.toBe(project.filename);
    expect(tool.frontmatter.tags).toEqual(['entity:tool']);
    expect(project.frontmatter.tags).toEqual(['entity:project']);
    expect(tool.frontmatter.imported_from?.layer).toBe('entity');
  });

  it('leaves out an entity without a creation time and says why', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      entities: [entity({ id: 'n-nots', name: 'Ghost', createdAt: null })],
    });

    expect(mapping.pages).toEqual([]);
    expect(mapping.omitted).toContainEqual({
      table: 'entities',
      id: 'n-nots',
      field: null,
      reason: 'the entity has no creation time, and its page needs one',
    });
  });

  it('replaces a fact by the fact that replaces it, and names loops, broken and skipped targets', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [
        fact({ id: 'f-old00001', content: 'Old rule', supersededBy: 'f-new00002' }),
        fact({ id: 'f-new00002', content: 'New rule' }),
        fact({ id: 'f-loopa001', content: 'Loop A', supersededBy: 'f-loopb002' }),
        fact({ id: 'f-loopb002', content: 'Loop B', supersededBy: 'f-loopa001' }),
        fact({ id: 'f-brok0001', content: 'Broken link', supersededBy: 'f-gone0002' }),
        fact({ id: 'f-ref00001', content: 'Points at a skipped fact', supersededBy: 'f-skip0003' }),
      ],
      supersessions: [
        { from: 'f-old00001', to: 'f-new00002' },
        { from: 'f-loopa001', to: 'f-loopb002' },
        { from: 'f-loopb002', to: 'f-loopa001' },
        { from: 'f-brok0001', to: 'f-gone0002' },
        { from: 'f-ref00001', to: 'f-skip0003' },
      ],
      chains: {
        broken: [{ from: 'f-brok0001', missing: 'f-gone0002' }],
        cycles: [['f-loopa001', 'f-loopb002']],
      },
      skipped: [{ table: 'facts', id: 'f-skip0003', reason: 'content is missing or is not text' }],
    });

    expect(mapping.replacements).toEqual([
      { from: pageOf(mapping, 'f-old00001').filename, to: pageOf(mapping, 'f-new00002').filename },
    ]);
    expect(pageOf(mapping, 'f-old00001').frontmatter.imported_from?.superseded_by).toBe('f-new00002');
    expect(mapping.omitted).toContainEqual({
      table: 'facts',
      id: 'f-loopa001',
      field: 'superseded_by',
      reason: 'replacement loop; no replacement is made',
    });
    expect(mapping.omitted).toContainEqual({
      table: 'facts',
      id: 'f-brok0001',
      field: 'superseded_by',
      reason: 'replacement target is missing from the database',
    });
    expect(mapping.omitted).toContainEqual({
      table: 'facts',
      id: 'f-ref00001',
      field: 'superseded_by',
      reason: 'replacement target was not imported',
    });
  });

  it('lists links that reach imported pages and keeps the weight as a number', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [
        fact({ id: 'f-aaaa0001', content: 'Alpha note' }),
        fact({ id: 'f-bbbb0002', content: 'Beta note' }),
      ],
      episodes: [episode({ id: 'e-cccc0003', situation: 'Situation text' })],
      entities: [entity({ id: 'n-dddd0004', name: 'Redis', entityType: 'tool' })],
      mentions: [
        { memoryId: 'f-aaaa0001', entityId: 'n-dddd0004', role: 'lead' },
        { memoryId: 'f-gone0009', entityId: 'n-dddd0004', role: null },
      ],
      edges: [
        {
          srcId: 'f-aaaa0001',
          dstId: 'f-bbbb0002',
          edgeType: 'related',
          weight: 0.5,
          createdAt: '2026-12-31T00:00:00.000Z',
        },
      ],
      legacyLinks: [{ factId: 'f-aaaa0001', episodeId: 'e-cccc0003', linkType: 'evidence' }],
    });

    const alpha = pageOf(mapping, 'f-aaaa0001');
    const beta = pageOf(mapping, 'f-bbbb0002');
    const epi = pageOf(mapping, 'e-cccc0003');
    expect(alpha.frontmatter.imported_from?.edges).toEqual([
      { to: 'e-cccc0003', type: 'evidence' },
      { to: 'f-bbbb0002', type: 'related', weight: 0.5, created_at: '2026-12-31T00:00:00.000Z' },
    ]);
    expect(mapping.links).toHaveLength(2);
    expect(mapping.links).toEqual(
      expect.arrayContaining([
        { from: alpha.filename, to: beta.filename, type: 'related' },
        { from: alpha.filename, to: epi.filename, type: 'evidence' },
      ]),
    );
    expect(alpha.frontmatter.about).toEqual(['Redis']);
    expect(pageOf(mapping, 'n-dddd0004').frontmatter.title).toBe('Redis');
    expect(mapping.omitted).toContainEqual({
      table: 'entity_mentions',
      id: 'f-aaaa0001',
      field: 'role',
      reason: 'the mention role is not kept; the entity name goes to about',
    });
    expect(mapping.omitted).toContainEqual({
      table: 'entity_mentions',
      id: 'f-gone0009',
      field: 'memory_id',
      reason: 'no imported page has this id',
    });
  });

  it('names an entity page the same way with or without a similar name beside it', () => {
    const alone = pageOf(
      mapReverieSnapshot({ ...emptySnapshot(), entities: [entity({ id: 'n-1', name: 'Redis' })] }),
      'n-1',
    );
    const beside = mapReverieSnapshot({
      ...emptySnapshot(),
      entities: [entity({ id: 'n-1', name: 'Redis' }), entity({ id: 'n-2', name: 'redis' })],
    });

    expect(alone.frontmatter.title).toBe('Redis');
    expect(alone.filename).toBe(titleToSlug(`Redis ${stableKey('entity', 'n-1', ENTITY_TIME).slice(0, 12)}`));
    expect(pageOf(beside, 'n-1').filename).toBe(alone.filename);
    expect(serializePage(pageOf(beside, 'n-1'))).toBe(serializePage(alone));
    expect(pageOf(beside, 'n-2').filename).not.toBe(alone.filename);
  });

  it('applies a chain of replacements from its oldest link, whatever the order of the names', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [
        fact({ id: 'f-aaaa0001', content: 'Zeta rule', supersededBy: 'f-bbbb0002' }),
        fact({ id: 'f-bbbb0002', content: 'Middle rule', supersededBy: 'f-cccc0003' }),
        fact({ id: 'f-cccc0003', content: 'Alpha rule' }),
      ],
      supersessions: [
        { from: 'f-bbbb0002', to: 'f-cccc0003' },
        { from: 'f-aaaa0001', to: 'f-bbbb0002' },
      ],
    });
    const names = ['f-aaaa0001', 'f-bbbb0002', 'f-cccc0003'].map((id) => pageOf(mapping, id).filename);

    expect(mapping.replacements).toEqual([
      { from: names[0], to: names[1] },
      { from: names[1], to: names[2] },
    ]);
    const superseded = new Set<string>();
    for (const { from, to } of mapping.replacements) {
      expect(superseded.has(to)).toBe(false);
      superseded.add(from);
    }
  });

  it('keeps the name of an entity without a creation time in the about of the page that mentions it', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-aaaa0001', content: 'Alpha note' })],
      entities: [entity({ id: 'n-nots', name: 'Ghost', createdAt: null })],
      mentions: [{ memoryId: 'f-aaaa0001', entityId: 'n-nots', role: null }],
    });

    expect(pageOf(mapping, 'f-aaaa0001').frontmatter.about).toEqual(['Ghost']);
    expect(mapping.omitted).toContainEqual({
      table: 'entities',
      id: 'n-nots',
      field: null,
      reason: 'the entity has no creation time, and its page needs one',
    });
    expect(mapping.omitted.some((item) => item.table === 'entity_mentions')).toBe(false);
  });

  it('keeps one name on a page when two entities share it, and names the entity left out', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-aaaa0001', content: 'Alpha note' })],
      entities: [
        entity({ id: 'n-1', name: 'Redis', entityType: 'tool' }),
        entity({ id: 'n-2', name: 'Redis', entityType: 'project' }),
      ],
      mentions: [
        { memoryId: 'f-aaaa0001', entityId: 'n-1', role: null },
        { memoryId: 'f-aaaa0001', entityId: 'n-2', role: null },
      ],
    });

    expect(pageOf(mapping, 'f-aaaa0001').frontmatter.about).toEqual(['Redis']);
    expect(mapping.omitted).toContainEqual({
      table: 'entity_mentions',
      id: 'n-2',
      field: 'name',
      reason: 'another entity with this name is already in about; one name is kept',
      memory: 'f-aaaa0001',
    });
  });

  it('names the other end and the type of each edge that is left out', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-bbbb0002', content: 'Beta note' })],
      edges: [
        { srcId: 'f-gone0001', dstId: 'f-bbbb0002', edgeType: 'related', weight: null, createdAt: null },
        { srcId: 'f-gone0001', dstId: 'f-cccc0003', edgeType: 'uses', weight: null, createdAt: null },
      ],
    });

    expect(mapping.omitted).toContainEqual({
      table: 'memory_edges',
      id: 'f-gone0001',
      field: 'src_id',
      reason: 'no imported page has this id',
      link: { to: 'f-bbbb0002', type: 'related' },
    });
    expect(mapping.omitted).toContainEqual({
      table: 'memory_edges',
      id: 'f-gone0001',
      field: 'src_id',
      reason: 'no imported page has this id',
      link: { to: 'f-cccc0003', type: 'uses' },
    });
  });

  it('leaves out an infinite confidence or weight and keeps the rest of the row', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [
        fact({ id: 'f-aaaa0001', content: 'Alpha note', confidence: Number.POSITIVE_INFINITY }),
        fact({ id: 'f-bbbb0002', content: 'Beta note' }),
      ],
      edges: [
        {
          srcId: 'f-aaaa0001',
          dstId: 'f-bbbb0002',
          edgeType: 'related',
          weight: Number.POSITIVE_INFINITY,
          createdAt: null,
        },
      ],
    });

    const alpha = pageOf(mapping, 'f-aaaa0001');
    expect(alpha.frontmatter.confidence).toBe('medium');
    expect(alpha.frontmatter.imported_from).not.toHaveProperty('confidence');
    expect(alpha.frontmatter.imported_from?.edges).toEqual([{ to: 'f-bbbb0002', type: 'related' }]);
    expect(mapping.links).toContainEqual({ from: alpha.filename, to: pageOf(mapping, 'f-bbbb0002').filename, type: 'related' });
    expect(mapping.omitted).toContainEqual({
      table: 'facts',
      id: 'f-aaaa0001',
      field: 'confidence',
      reason: expect.any(String),
    });
    expect(mapping.omitted).toContainEqual({
      table: 'memory_edges',
      id: 'f-aaaa0001',
      field: 'weight',
      reason: expect.any(String),
      link: { to: 'f-bbbb0002', type: 'related' },
    });
  });

  it('leaves out empty tags, and names an entity with an empty name by its id tail', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-aaaa0001', content: 'Alpha note', tags: ['', 'ops'] })],
      entities: [entity({ id: 'n-1', name: '   ' })],
      mentions: [{ memoryId: 'f-aaaa0001', entityId: 'n-1', role: null }],
    });

    const page = pageOf(mapping, 'f-aaaa0001');
    expect(page.frontmatter.tags).toEqual(['ops']);
    expect(page.frontmatter.about).toEqual(['n-1']);
  });

  it('passes the reader skips and notes through, with their reasons', () => {
    const note = {
      table: 'facts',
      id: 'f-cccc0003',
      field: 'accessed_at',
      reason: 'accessed_at is not a valid date; the row is kept without it',
    };
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      skipped: [{ table: 'facts', id: 'f-bad00001', reason: 'content is missing or is not text' }],
      notes: [note],
    });

    expect(mapping.omitted).toContainEqual({
      table: 'facts',
      id: 'f-bad00001',
      field: null,
      reason: 'content is missing or is not text',
    });
    expect(mapping.notes).toEqual([note]);
  });

  const confidenceCases: Array<[string, number | null, 'high' | 'medium' | 'low']> = [
    ['f-conf0001', null, 'medium'],
    ['f-conf0002', 0.5, 'medium'],
    ['f-conf0003', 0.49, 'low'],
    ['f-conf0004', 0.8, 'high'],
    ['f-conf0005', 0.82, 'high'],
  ];
  for (const [id, raw, level] of confidenceCases) {
    it(`sets the page level to ${level} and keeps the source value ${raw ?? 'absent'} in imported_from`, () => {
      const mapping = mapReverieSnapshot({
        ...emptySnapshot(),
        facts: [fact({ id, content: `Confidence ${id}`, confidence: raw })],
      });

      const page = pageOf(mapping, id);
      expect(page.frontmatter.confidence).toBe(level);
      expect(page.frontmatter.imported_from?.confidence).toBe(raw ?? undefined);
    });
  }

  it.each([
    ['with a path with spaces', 'Refunds go to the card (plik: /home/ana/my notes/refund spec.md)', '/home/ana/my notes/refund spec.md'],
    ['with a Windows drive path', 'Refunds go to the card (plik: C:\\Users\\Ana\\Docs (old)\\refund spec.md)', 'C:\\Users\\Ana\\Docs (old)\\refund spec.md'],
    ['with a Windows path with slashes', 'Refunds go to the card (plik: D:/Docs/refund.md)', 'D:/Docs/refund.md'],
    ['with a share path', 'Refunds go to the card (plik: \\\\server\\share\\refund.md)', '\\\\server\\share\\refund.md'],
  ])('keeps the file named at the end of the text as a mirror source, %s, and the text as written', (_label, content, path) => {
    const mapping = mapReverieSnapshot({ ...emptySnapshot(), facts: [fact({ id: 'f-mirr0001', content })] });

    const page = pageOf(mapping, 'f-mirr0001');
    expect(page.frontmatter.sources).toEqual([`mirror:${path}`]);
    expect(page.content).toBe(content);
  });

  it.each([
    ['in the middle of a sentence', 'Refunds (plik: /home/ana/refund.md) go to the card.'],
    ['followed by another parenthesis at the end', 'Refunds (plik: /home/ana/refund.md) go to the card (see notes)'],
    ['with a relative path', 'Refunds go to the card (plik: notes/refund.md)'],
    ['glued to the word before it', 'Refunds go to the card(plik: /home/ana/refund.md)'],
    ['with a padded path', 'Refunds go to the card (plik: /home/ana/refund.md )'],
    ['with a parenthesis that never closes', 'Refunds go to the card (plik: /home/ana/refund (old.md)'],
    ['followed by a note after a comma', 'Refunds go to the card (plik: /home/ana/refund.md, sekcja 2)'],
    ['with a comma in its name', 'Refunds go to the card (plik: /home/ana/refund, v2.md)'],
    ['with a comma and no space in its name', 'Refunds go to the card (plik: /home/ana/refund,v2.md)'],
  ])('keeps a file mentioned %s as plain text, with no mirror source', (_label, content) => {
    const mapping = mapReverieSnapshot({ ...emptySnapshot(), facts: [fact({ id: 'f-mirr0001', content })] });

    const page = pageOf(mapping, 'f-mirr0001');
    expect(page.frontmatter.sources).toEqual([]);
    expect(page.content).toBe(content);
  });

  it('keeps the page digest of a mirror page so a second import finds it unchanged', () => {
    const snapshot: ReverieSnapshot = {
      ...emptySnapshot(),
      facts: [fact({ id: 'f-mirr0001', content: 'Refunds go to the card (plik: /home/ana/my notes/refund spec.md)' })],
    };

    const first = mapReverieSnapshot(snapshot);
    const again = mapReverieSnapshot(snapshot);

    expect(again.pages).toEqual(first.pages);
    expect(again.journal).toEqual(first.journal);
    const page = pageOf(first, 'f-mirr0001');
    const stored = page.frontmatter.imported_from;
    if (stored === undefined) throw new Error('no imported_from');
    // The stored digest is the digest of the page without it, which is how a later import reads the page back.
    const { page_digest: digest, ...importedFrom } = stored;
    const readBack: WikiPage = { ...page, frontmatter: { ...page.frontmatter, imported_from: importedFrom } };
    expect(normalizedDigest(serializePage(readBack))).toBe(digest);
  });

  it('names a mention of an entity with no name by the tail of its id, as its page is titled', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-aaaa0001', content: 'Alpha note' })],
      entities: [entity({ id: 'n-0badbeef', name: '  ' })],
      mentions: [{ memoryId: 'f-aaaa0001', entityId: 'n-0badbeef', role: null }],
    });

    expect(pageOf(mapping, 'f-aaaa0001').frontmatter.about).toEqual(['0badbeef']);
    expect(pageOf(mapping, 'n-0badbeef').frontmatter.title).toBe('0badbeef');
  });

  it('keeps a link of a kind outside the link rules in imported_from.edges and in the links to map', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-aaaa0001', content: 'Alpha note' }), fact({ id: 'f-bbbb0002', content: 'Beta note' })],
      edges: [
        { srcId: 'f-aaaa0001', dstId: 'f-bbbb0002', edgeType: 'RELATED_TO', weight: null, createdAt: null },
        { srcId: 'f-aaaa0001', dstId: 'f-bbbb0002', edgeType: 'is part of', weight: null, createdAt: null },
      ],
    });

    const alpha = pageOf(mapping, 'f-aaaa0001');
    const beta = pageOf(mapping, 'f-bbbb0002');
    expect(alpha.frontmatter.imported_from?.edges).toHaveLength(2);
    expect(alpha.frontmatter.imported_from?.edges).toEqual(
      expect.arrayContaining([
        { to: 'f-bbbb0002', type: 'RELATED_TO' },
        { to: 'f-bbbb0002', type: 'is part of' },
      ]),
    );
    expect(mapping.links).toHaveLength(2);
    expect(mapping.links).toEqual(
      expect.arrayContaining([
        { from: alpha.filename, to: beta.filename, type: 'RELATED_TO' },
        { from: alpha.filename, to: beta.filename, type: 'is part of' },
      ]),
    );
    expect(mapping.omitted.some((item) => item.table === 'memory_edges')).toBe(false);
  });

  it('keeps a link from an entry to an entity in imported_from.edges, its name in about and its link to the entity page', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-aaaa0001', content: 'Alpha note' })],
      entities: [entity({ id: 'n-0badbeef', name: 'Redis' })],
      mentions: [{ memoryId: 'f-aaaa0001', entityId: 'n-0badbeef', role: null }],
      edges: [{ srcId: 'f-aaaa0001', dstId: 'n-0badbeef', edgeType: 'uses', weight: null, createdAt: null }],
    });

    const alpha = pageOf(mapping, 'f-aaaa0001');
    expect(alpha.frontmatter.about).toEqual(['Redis']);
    expect(alpha.frontmatter.imported_from?.edges).toEqual([{ to: 'n-0badbeef', type: 'uses' }]);
    expect(mapping.links).toEqual([{ from: alpha.filename, to: pageOf(mapping, 'n-0badbeef').filename, type: 'uses' }]);
  });

  it('keeps a fact-episode link in imported_from.edges and its link to the episode page', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-aaaa0001', content: 'Alpha note' })],
      episodes: [episode({ id: 'e-eeee0005', situation: 'Deploy broke' })],
      legacyLinks: [{ factId: 'f-aaaa0001', episodeId: 'e-eeee0005', linkType: 'evidence' }],
    });

    const alpha = pageOf(mapping, 'f-aaaa0001');
    expect(alpha.frontmatter.imported_from?.edges).toEqual([{ to: 'e-eeee0005', type: 'evidence' }]);
    expect(mapping.links).toEqual([{ from: alpha.filename, to: pageOf(mapping, 'e-eeee0005').filename, type: 'evidence' }]);
  });

  it('keeps an edge whose other end has no page in imported_from.edges, with no link', () => {
    const mapping = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [fact({ id: 'f-aaaa0001', content: 'Alpha note' })],
      edges: [{ srcId: 'f-aaaa0001', dstId: 'f-gone0002', edgeType: 'RELATED_TO', weight: 0.4, createdAt: null }],
    });

    expect(pageOf(mapping, 'f-aaaa0001').frontmatter.imported_from?.edges).toEqual([
      { to: 'f-gone0002', type: 'RELATED_TO', weight: 0.4 },
    ]);
    expect(mapping.links).toEqual([]);
  });

  it('changes the source digest with a link and not with an access time', () => {
    const base = fact({ id: 'f-aaaa0001', content: 'Alpha note', accessedAt: '2027-01-01T09:00:00.000Z' });
    const beta = fact({ id: 'f-bbbb0002', content: 'Beta note' });
    const before = mapReverieSnapshot({ ...emptySnapshot(), facts: [base] });
    const accessed = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [{ ...base, accessedAt: '2027-01-02T09:00:00.000Z' }],
    });
    const linked = mapReverieSnapshot({
      ...emptySnapshot(),
      facts: [base, beta],
      edges: [{ srcId: 'f-aaaa0001', dstId: 'f-bbbb0002', edgeType: 'related', weight: 0.5, createdAt: null }],
    });

    expect(journalOf(accessed, base.key).sourceDigest).toBe(journalOf(before, base.key).sourceDigest);
    expect(journalOf(accessed, base.key).accessedAt).toBe('2027-01-02T09:00:00.000Z');
    expect(journalOf(linked, base.key).sourceDigest).not.toBe(journalOf(before, base.key).sourceDigest);
  });

  it('gives the same page bytes for two runs, a reversed input and a different clock', () => {
    const full: ReverieSnapshot = {
      ...emptySnapshot(),
      facts: [
        fact({
          id: 'f-aaaa0001',
          content: 'Alpha note',
          subtype: 'user',
          tags: ['a'],
          confidence: 0.82,
          supersededBy: 'f-bbbb0002',
          accessedAt: '2027-01-01T09:00:00.000Z',
        }),
        fact({ id: 'f-bbbb0002', content: 'Beta note' }),
        fact({ id: 'f-cccc0003', content: 'Same title', key: 'cccccccccccc3' }),
        fact({ id: 'f-dddd0004', content: 'Same title', key: 'dddddddddddd4' }),
      ],
      episodes: [
        episode({
          id: 'e-eeee0005',
          situation: 'Deploy broke',
          action: 'Rolled back',
          outcome: 'Stable',
          tags: ['ops'],
        }),
      ],
      entities: [
        entity({ id: 'n-1', name: 'Redis', entityType: 'tool' }),
        entity({ id: 'n-2', name: 'Redis', entityType: 'project' }),
        entity({ id: 'n-3', name: 'Postgres', entityType: 'tool' }),
      ],
      mentions: [
        { memoryId: 'f-aaaa0001', entityId: 'n-1', role: null },
        { memoryId: 'e-eeee0005', entityId: 'n-2', role: 'lead' },
      ],
      edges: [
        { srcId: 'f-aaaa0001', dstId: 'f-bbbb0002', edgeType: 'related', weight: 0.5, createdAt: null },
        { srcId: 'e-eeee0005', dstId: 'n-3', edgeType: 'uses', weight: null, createdAt: null },
      ],
      legacyLinks: [{ factId: 'f-bbbb0002', episodeId: 'e-eeee0005', linkType: 'evidence' }],
      supersessions: [{ from: 'f-aaaa0001', to: 'f-bbbb0002' }],
      skipped: [{ table: 'facts', id: 'f-bad00001', reason: 'content is missing or is not text' }],
      notes: [{ table: 'facts', id: 'f-cccc0003', field: 'accessed_at', reason: 'not a valid date' }],
    };
    const reversed: ReverieSnapshot = {
      ...full,
      facts: [...full.facts].reverse(),
      episodes: [...full.episodes].reverse(),
      entities: [...full.entities].reverse(),
      mentions: [...full.mentions].reverse(),
      edges: [...full.edges].reverse(),
      legacyLinks: [...full.legacyLinks].reverse(),
      supersessions: [...full.supersessions].reverse(),
      skipped: [...full.skipped].reverse(),
      notes: [...full.notes].reverse(),
    };

    const render = (mapping: ReverieMapping): string =>
      JSON.stringify({
        pages: mapping.pages.map((page) => serializePage(page)),
        replacements: mapping.replacements,
        links: mapping.links,
        journal: mapping.journal,
        omitted: mapping.omitted,
        notes: mapping.notes,
      });

    const first = mapReverieSnapshot(full);
    const again = mapReverieSnapshot(full);
    const flipped = mapReverieSnapshot(reversed);
    expect(render(again)).toBe(render(first));
    expect(flipped.pages.map((page) => serializePage(page))).toEqual(first.pages.map((page) => serializePage(page)));
    expect(render(flipped)).toBe(render(first));

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2030-06-01T12:00:00.000Z'));
      expect(render(mapReverieSnapshot(full))).toBe(render(first));
    } finally {
      vi.useRealTimers();
    }
  });
});
