/**
 * Tests for the typed wiki graph (OMC_WIKI_GRAPH=1).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { ingestKnowledge } from '../ingest.js';
import { parseRelationSchema, readOntologyRelationTypes, readRelationSchema } from '../relations.js';
import { buildAllTools, buildListToolsResponse } from '../../../mcp/tool-registry.js';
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

describe('wiki_ingest relations are validated on write (sub-step c)', () => {
  const SCHEMA_TEXT = [
    '# Wiki Schema',
    '',
    '## Relations',
    '',
    '| Relation | From (tag) | To (tag) | Notes |',
    '|---|---|---|---|',
    '| CONTRIBUTED_TO | person | service | |',
    '',
  ].join('\n');
  const EVIDENCE = 'Alice wrote the billing retry logic';

  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGraph: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-ingest-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_GRAPH = '1';
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), SCHEMA_TEXT);
    ingestKnowledge(tempDir, { title: 'Billing', content: 'Billing service.', tags: ['service'], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'Cache', content: 'Cache layer.', tags: ['concept'], category: 'reference' });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousGraph === undefined) delete process.env.OMC_WIKI_GRAPH;
    else process.env.OMC_WIKI_GRAPH = previousGraph;
  });

  function ingestAlice(relations: Array<{ rel: string; to: string; evidence: string }>, sources: string[] = ['session-1']) {
    return ingestKnowledge(tempDir, {
      title: 'Alice',
      content: `${EVIDENCE}.`,
      tags: ['person'],
      category: 'reference',
      sources,
      relations,
    });
  }

  it('stores a relation whose type, tags, target and evidence all check out', () => {
    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'Billing', evidence: EVIDENCE }]);

    expect(result.rejectedRelations).toEqual([]);
    expect(readPage(tempDir, 'alice.md')?.frontmatter.relations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'session-1', evidence: EVIDENCE },
    ]);
  });

  it('rejects a target whose tags lack the To tag, and still saves the page', () => {
    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'Cache', evidence: EVIDENCE }]);

    expect(result.rejectedRelations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'Cache', reason: expect.stringContaining('range') },
    ]);
    expect(readPage(tempDir, 'alice.md')?.frontmatter.relations).toBeUndefined();
  });

  it('rejects evidence that is not in the ingested content or the page', () => {
    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'Billing', evidence: 'Alice ran the cache warmup' }]);

    expect(result.rejectedRelations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'Billing', reason: 'evidence not found' },
    ]);
  });

  it('rejects a relation type that is not in the schema table', () => {
    const result = ingestAlice([{ rel: 'OWNS', to: 'Billing', evidence: EVIDENCE }]);

    expect(result.rejectedRelations).toEqual([
      { rel: 'OWNS', to: 'Billing', reason: expect.stringContaining('OWNS') },
    ]);
  });

  it('rejects a relation with no source, when the ingest has no sources either', () => {
    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'Billing', evidence: EVIDENCE }], []);

    expect(result.rejectedRelations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'Billing', reason: 'missing evidence or source' },
    ]);
  });

  it('rejects a subject page whose tags lack the From tag', () => {
    const result = ingestKnowledge(tempDir, {
      title: 'Dave',
      content: `${EVIDENCE}.`,
      tags: ['tool'],
      category: 'reference',
      sources: ['session-1'],
      relations: [{ rel: 'CONTRIBUTED_TO', to: 'Billing', evidence: EVIDENCE }],
    });

    expect(result.rejectedRelations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'Billing', reason: expect.stringContaining('domain') },
    ]);
  });

  it('rejects a target page that does not exist', () => {
    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'Ghost', evidence: EVIDENCE }]);

    expect(result.rejectedRelations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'Ghost', reason: 'target page not found' },
    ]);
  });

  it('ignores relations with a graph mode notice when the wiki has no Relations section', async () => {
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), '# Wiki Schema\n');

    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'Billing', evidence: EVIDENCE }]);

    expect(result.notice).toBe('graph mode off');
    expect(result.rejectedRelations).toBeUndefined();
    expect(readPage(tempDir, 'alice.md')?.frontmatter.relations).toBeUndefined();
  });

  it('ignores relations with a graph mode notice when the switch is off', () => {
    delete process.env.OMC_WIKI_GRAPH;

    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'Billing', evidence: EVIDENCE }]);

    expect(result.notice).toBe('graph mode off');
    expect(readPage(tempDir, 'alice.md')?.frontmatter.relations).toBeUndefined();
  });
});

describe('graph-mode tool surface (OMC_WIKI_GRAPH)', () => {
  it('lists wiki_ingest without relations when the switch is off, and with relations when on', () => {
    const off = buildListToolsResponse(undefined, buildAllTools({}));
    const on = buildListToolsResponse(undefined, buildAllTools({ OMC_WIKI_GRAPH: '1' }));

    const ingestOff = off.tools.find(tool => tool.name === 'wiki_ingest');
    const ingestOn = on.tools.find(tool => tool.name === 'wiki_ingest');
    expect(Object.keys(ingestOff!.inputSchema.properties)).not.toContain('relations');
    expect(Object.keys(ingestOn!.inputSchema.properties)).toContain('relations');
  });
});
