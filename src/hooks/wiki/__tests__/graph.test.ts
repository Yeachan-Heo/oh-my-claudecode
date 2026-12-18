/**
 * Tests for the typed wiki graph (OMC_WIKI_GRAPH=1).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { ingestKnowledge } from '../ingest.js';
import { parseRelationSchema, readOntologyRelationTypes, readRelationSchema } from '../relations.js';
import { parseFrontmatter, readPage, serializePage, writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage, type WikiRelation } from '../types.js';

const FRONTMATTER_BASE = {
  title: 'Alice',
  tags: ['person'],
  created: '2026-01-01T00:00:00.000Z',
  updated: '2026-01-01T00:00:00.000Z',
  sources: [],
  links: [],
  category: 'reference' as const,
  confidence: 'medium' as const,
  schemaVersion: WIKI_SCHEMA_VERSION,
};

describe('wiki frontmatter keeps graph fields and unknown keys (sub-step a)', () => {
  it('keeps an unknown frontmatter line in extra and writes it back unchanged', () => {
    const raw = [
      '---',
      'title: "Alice"',
      'tags: ["person"]',
      'created: 2026-01-01T00:00:00.000Z',
      'updated: 2026-01-01T00:00:00.000Z',
      'sources: []',
      'links: []',
      'category: reference',
      'confidence: medium',
      'schemaVersion: 1',
      'foo: bar',
      '---',
      '',
      '# Alice',
      '',
    ].join('\n');

    const parsed = parseFrontmatter(raw);

    expect(parsed?.frontmatter.extra).toEqual(['foo: bar']);
    expect(serializePage({ filename: 'alice.md', frontmatter: parsed!.frontmatter, content: parsed!.content })).toBe(raw);
  });

  it('round-trips relations, aliases and merged_from', () => {
    const relation: WikiRelation = {
      rel: 'CONTRIBUTED_TO',
      to: 'billing.md',
      source: 'raw/retry.md',
      evidence: 'Alice wrote the "billing" retry logic',
      since: '2026-02-01',
      confidence: 'high',
    };
    const page: WikiPage = {
      filename: 'alice.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        aliases: ['Alice A.'],
        merged_from: ['seu.md'],
        relations: [relation],
      },
      content: '\n# Alice\n',
    };

    const parsed = parseFrontmatter(serializePage(page));

    expect(parsed?.frontmatter.relations).toEqual([relation]);
    expect(parsed?.frontmatter.aliases).toEqual(['Alice A.']);
    expect(parsed?.frontmatter.merged_from).toEqual(['seu.md']);
  });

  it('keeps a malformed relations line as an unknown line instead of dropping it', () => {
    const raw = [
      '---',
      'title: "Alice"',
      'tags: ["person"]',
      'created: 2026-01-01T00:00:00.000Z',
      'updated: 2026-01-01T00:00:00.000Z',
      'sources: []',
      'links: []',
      'category: reference',
      'confidence: medium',
      'schemaVersion: 1',
      'relations: [not json',
      '---',
      '',
      '# Alice',
      '',
    ].join('\n');

    const parsed = parseFrontmatter(raw);

    expect(parsed?.frontmatter.relations).toBeUndefined();
    expect(parsed?.frontmatter.extra).toEqual(['relations: [not json']);
  });
});

describe('wiki page writes keep graph fields and unknown keys', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-test-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  it('keeps relations, aliases and an unknown key through a later ingest, with the graph switch off', () => {
    writePage(tempDir, {
      filename: 'alice.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        aliases: ['Alice A.'],
        relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/retry.md', evidence: 'Alice wrote it' }],
        extra: ['foo: bar'],
      },
      content: '\n# Alice\n',
    });

    ingestKnowledge(tempDir, {
      title: 'Alice',
      content: 'Later note.',
      tags: ['person'],
      category: 'reference',
      sources: ['session-2'],
    });

    const page = readPage(tempDir, 'alice.md');
    expect(page?.frontmatter.aliases).toEqual(['Alice A.']);
    expect(page?.frontmatter.relations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/retry.md', evidence: 'Alice wrote it' },
    ]);
    expect(page?.frontmatter.extra).toEqual(['foo: bar']);
  });
});

describe('SCHEMA.md Relations section (sub-step b)', () => {
  const SCHEMA = [
    '# Wiki Schema',
    '',
    '## Relations',
    '<!-- Graph mode. -->',
    'Competency questions:',
    '- Which engineers contributed to services?',
    '',
    '| Relation | From (tag) | To (tag) | Notes |',
    '|---|---|---|---|',
    '| CONTRIBUTED_TO | person | service | |',
    '| AFFECTED | incident | service | attrs: severity |',
    '| RELATED_TO | person | person | |',
    '| owns | person | service | |',
    '',
    'Candidate relations:',
    '- MENTORS',
    '',
    '## Taxonomy',
    '',
    '| Relation | From | To |',
    '|---|---|---|',
    '| NOT_THIS | a | b |',
    '',
  ].join('\n');

  it('keeps only uppercase table rows other than RELATED_TO, with domain and range tags', () => {
    const schema = parseRelationSchema(SCHEMA);

    expect(schema?.relations).toEqual([
      { rel: 'CONTRIBUTED_TO', from: 'person', to: 'service', notes: '' },
      { rel: 'AFFECTED', from: 'incident', to: 'service', notes: 'attrs: severity' },
    ]);
  });

  it('reads competency questions and candidates without turning candidates into relations', () => {
    const schema = parseRelationSchema(SCHEMA);

    expect(schema?.competencyQuestions).toEqual(['Which engineers contributed to services?']);
    expect(schema?.candidates).toEqual(['MENTORS']);
    expect(schema?.relations.map(r => r.rel)).not.toContain('MENTORS');
  });

  it('returns null when the file has no Relations section', () => {
    expect(parseRelationSchema('# Wiki Schema\n\n## Taxonomy\n\n| Relation |\n|---|\n| X |\n')).toBeNull();
  });

  describe('files on disk', () => {
    let tempDir: string;
    let previousHome: string | undefined;
    let previousUserProfile: string | undefined;

    beforeEach(async () => {
      tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-schema-'));
      previousHome = process.env.HOME;
      previousUserProfile = process.env.USERPROFILE;
      process.env.HOME = tempDir;
      process.env.USERPROFILE = tempDir;
    });

    afterEach(async () => {
      await fsp.rm(tempDir, { recursive: true, force: true });
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    });

    it('reads .omc/wiki/SCHEMA.md and reports no schema when the file is missing', async () => {
      expect(readRelationSchema(tempDir)).toBeNull();

      await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
      await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), SCHEMA);

      expect(readRelationSchema(tempDir)?.relations.map(r => r.rel)).toEqual(['CONTRIBUTED_TO', 'AFFECTED']);
    });

    it('reads relation_types from ontology.json when it exists, and nothing otherwise', async () => {
      expect(readOntologyRelationTypes(tempDir)).toBeNull();

      await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
      await fsp.writeFile(
        path.join(tempDir, '.omc', 'wiki', 'ontology.json'),
        JSON.stringify({ relation_types: ['OWNS'] }),
      );

      expect(readOntologyRelationTypes(tempDir)).toEqual(['OWNS']);
    });
  });
});
