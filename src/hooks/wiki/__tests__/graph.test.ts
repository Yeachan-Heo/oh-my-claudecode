/**
 * Tests for the typed wiki graph (OMC_WIKI_GRAPH=1).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import fsp from 'fs/promises';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { ingestKnowledge } from '../ingest.js';
import {
  activeRelationSchema,
  linkPage,
  parseRelationSchema,
  readOntologyRelationTypes,
  readRelationSchema,
  unlinkPage,
} from '../relations.js';
import { buildAllTools, buildListToolsResponse } from '../../../mcp/tool-registry.js';
import { parseFrontmatter, readPage, serializePage, writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage, type WikiPageFrontmatter, type WikiRelation } from '../types.js';
import { lintWiki } from '../lint.js';
import { liveRelations, NEIGHBOR_LIMIT, neighborhoodOf, neighborsOf, runWikiGraph } from '../graph.js';
import { deletePage, readLog } from '../storage.js';
import { runWikiRelationAudit } from '../audit.js';
import { runWikiMerge } from '../merge.js';
import { runWikiLifecycle } from '../lifecycle.js';
import { getBuiltinSkill } from '../../../features/builtin-skills/skills.js';
import { wikiMergeTool } from '../../../tools/wiki-graph-tools.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';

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

  it('round-trips relations and aliases', () => {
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
        relations: [relation],
      },
      content: '\n# Alice\n',
    };

    const parsed = parseFrontmatter(serializePage(page));

    expect(parsed?.frontmatter.relations).toEqual([relation]);
    expect(parsed?.frontmatter.aliases).toEqual(['Alice A.']);
  });

  it('keeps the blank lines inside an unknown block scalar and writes them back', () => {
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
      'notes: |',
      '  para one',
      '',
      '  para two',
      '---',
      '',
      '# Alice',
      '',
    ].join('\n');

    const parsed = parseFrontmatter(raw);

    expect(parsed?.frontmatter.extra).toEqual(['notes: |', '  para one', '', '  para two']);
    expect(serializePage({ filename: 'alice.md', frontmatter: parsed!.frontmatter, content: parsed!.content })).toBe(raw);
  });

  it('keeps a hand-written unknown key line as an unknown line, since no operation writes that key', () => {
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
      'reviewer_notes: ["seu.md"]',
      '---',
      '',
      '# Alice',
      '',
    ].join('\n');

    const parsed = parseFrontmatter(raw);

    expect(parsed?.frontmatter).not.toHaveProperty('reviewer_notes');
    expect(parsed?.frontmatter.extra).toEqual(['reviewer_notes: ["seu.md"]']);
    expect(serializePage({ filename: 'alice.md', frontmatter: parsed!.frontmatter, content: parsed!.content })).toBe(raw);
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

  it('reads known keys only from their own lines: nested lines of an unknown block do not override them after a rewrite', () => {
    const raw = [
      '---',
      'meta:',
      '  title: "Nested"',
      '  created: 2020-01-01T00:00:00.000Z',
      'title: "Alice"',
      'tags: ["person"]',
      'created: 2026-01-01T00:00:00.000Z',
      'updated: 2026-01-01T00:00:00.000Z',
      'sources: []',
      'links: []',
      'category: reference',
      'confidence: medium',
      'schemaVersion: 1',
      '---',
      '',
      '# Alice',
      '',
    ].join('\n');

    const first = parseFrontmatter(raw);
    expect(first?.frontmatter.title).toBe('Alice');
    expect(first?.frontmatter.created).toBe('2026-01-01T00:00:00.000Z');
    expect(first?.frontmatter.extra).toEqual(['meta:', '  title: "Nested"', '  created: 2020-01-01T00:00:00.000Z']);

    const rewritten = parseFrontmatter(serializePage({ filename: 'alice.md', frontmatter: first!.frontmatter, content: first!.content }));
    expect(rewritten?.frontmatter.title).toBe('Alice');
    expect(rewritten?.frontmatter.created).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('ingest next to a malformed relations line', () => {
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

  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGraph: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-malformed-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_GRAPH = '1';
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), SCHEMA_TEXT);
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'alice.md'), [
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
    ].join('\n'));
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

  it('refuses the new relations with a reason and keeps the page to one relations line', () => {
    const result = ingestKnowledge(tempDir, {
      title: 'Alice',
      content: 'Alice wrote the billing retry logic.',
      tags: ['person'],
      category: 'reference',
      sources: ['raw/facts.md'],
      relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing', evidence: 'Alice wrote the billing retry logic' }],
    });

    expect(result.rejectedRelations).toEqual([{
      rel: 'CONTRIBUTED_TO',
      to: 'billing',
      reason: 'relations line in page is not valid JSON; fix it by hand',
    }]);
    const file = readFileSync(path.join(tempDir, '.omc', 'wiki', 'alice.md'), 'utf-8');
    expect(file.match(/^relations:/gm)).toHaveLength(1);
    expect(file).toContain('relations: [not json');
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

  it('reads no competency questions or candidate lists, and no candidate becomes a relation', () => {
    const schema = parseRelationSchema(SCHEMA);

    expect(schema).not.toHaveProperty('competencyQuestions');
    expect(schema).not.toHaveProperty('candidates');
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

  it('accepts a target named by its filename, as wiki_query prints it', () => {
    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'billing.md', evidence: EVIDENCE }]);

    expect(result.rejectedRelations).toEqual([]);
    expect(readPage(tempDir, 'alice.md')?.frontmatter.relations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'session-1', evidence: EVIDENCE },
    ]);
  });

  it('rejects a target filename whose page does not exist', () => {
    const result = ingestAlice([{ rel: 'CONTRIBUTED_TO', to: 'ghost.md', evidence: EVIDENCE }]);

    expect(result.rejectedRelations).toEqual([
      { rel: 'CONTRIBUTED_TO', to: 'ghost.md', reason: 'target page not found' },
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

describe('graph lint checks (sub-step d)', () => {
  const SCHEMA_TEXT = [
    '# Wiki Schema',
    '',
    '## Relations',
    '',
    '| Relation | From (tag) | To (tag) | Notes |',
    '|---|---|---|---|',
    '| CONTRIBUTED_TO | person | service | |',
    '| AFFECTED | incident | service | |',
    '',
  ].join('\n');
  const EVIDENCE = 'Alice wrote the billing retry logic';

  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGraph: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-lint-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_GRAPH = '1';
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), SCHEMA_TEXT);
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

  /** Write a page directly, bypassing ingest validation, so lint sees the stored state. */
  function writeGraphPage(filename: string, tags: string[], content: string, extra: Partial<WikiPageFrontmatter> = {}): void {
    writePage(tempDir, {
      filename,
      frontmatter: {
        title: filename.replace(/\.md$/, ''),
        tags,
        created: '2026-01-01T00:00:00.000Z',
        updated: '2026-01-01T00:00:00.000Z',
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        ...extra,
      },
      content,
    });
  }

  function graphIssues(types: string[]) {
    return lintWiki(tempDir).issues.filter(issue => types.includes(issue.type));
  }

  it('reports a relation whose type is not in the schema as relation-invalid', () => {
    writeGraphPage('alice.md', ['person'], `\n# Alice\n\n${EVIDENCE}.\n`, {
      relations: [{ rel: 'OWNS', to: 'billing.md', source: 'raw/x.md', evidence: EVIDENCE }],
    });
    writeGraphPage('billing.md', ['service'], '\n# Billing\n');

    const issues = graphIssues(['relation-invalid']);

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ page: 'alice.md', severity: 'error' });
    expect(issues[0].message).toContain('OWNS');
  });

  it('reports a relation whose evidence has left the source page as relation-dead', () => {
    writeGraphPage('alice.md', ['person'], '\n# Alice\n\nAlice reviews the cache.\n', {
      relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/x.md', evidence: EVIDENCE }],
    });
    writeGraphPage('billing.md', ['service'], '\n# Billing\n');

    expect(graphIssues(['relation-dead']).map(issue => issue.page)).toEqual(['alice.md']);
    expect(graphIssues(['relation-invalid'])).toEqual([]);
  });

  it('reports two pages that share an alias as alias-shared, without merging them', () => {
    writeGraphPage('seu.md', ['org'], '\n# SEU\n', { aliases: ['SEU'] });
    writeGraphPage('seu-lab.md', ['org'], '\n# SEU lab\n', { aliases: ['seu'] });

    const issues = graphIssues(['alias-shared']);

    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('seu.md');
    expect(issues[0].message).toContain('seu-lab.md');
    expect(readPage(tempDir, 'seu.md')).not.toBeNull();
    expect(readPage(tempDir, 'seu-lab.md')).not.toBeNull();
  });

  it('reports a difference between ontology.json relation_types and the schema table as relation-vocab-drift', async () => {
    await fsp.writeFile(
      path.join(tempDir, '.omc', 'wiki', 'ontology.json'),
      JSON.stringify({ relation_types: ['OWNS'] }),
    );

    const issues = graphIssues(['relation-vocab-drift']);

    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('OWNS');
    expect(issues[0].message).toContain('CONTRIBUTED_TO');
  });

  it('runs no graph checks when the switch is off', () => {
    delete process.env.OMC_WIKI_GRAPH;
    writeGraphPage('alice.md', ['person'], '\n# Alice\n\nAlice reviews the cache.\n', {
      relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/x.md', evidence: EVIDENCE }],
      aliases: ['SEU'],
    });
    writeGraphPage('seu.md', ['org'], '\n# SEU\n', { aliases: ['SEU'] });

    expect(graphIssues(['relation-dead', 'relation-invalid', 'alias-shared', 'relation-vocab-drift'])).toEqual([]);
  });
});

describe('wiki_graph queries (sub-step e)', () => {
  const SCHEMA_TEXT = [
    '# Wiki Schema',
    '',
    '## Relations',
    '',
    '| Relation | From (tag) | To (tag) | Notes |',
    '|---|---|---|---|',
    '| CONTRIBUTED_TO | person | service | |',
    '| DEPENDS_ON | service | service | |',
    '',
  ].join('\n');

  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGraph: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-query-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_GRAPH = '1';
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), SCHEMA_TEXT);

    // Graph: alice -> billing -> db, and a separate cache -> redis pair.
    ingestKnowledge(tempDir, { title: 'db', content: 'Database.', tags: ['service'], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'redis', content: 'Redis.', tags: ['service'], category: 'reference' });
    ingestKnowledge(tempDir, {
      title: 'billing',
      content: 'Billing calls the db for every retry.',
      tags: ['service'],
      category: 'reference',
      sources: ['raw/billing.md'],
      relations: [{ rel: 'DEPENDS_ON', to: 'db', evidence: 'Billing calls the db for every retry', since: '2026-02-01' }],
    });
    ingestKnowledge(tempDir, {
      title: 'alice',
      content: 'Alice wrote the billing retry logic.',
      tags: ['person'],
      category: 'reference',
      sources: ['session-1'],
      relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing', evidence: 'Alice wrote the billing retry logic', since: '2026-03-01' }],
    });
    ingestKnowledge(tempDir, {
      title: 'cache',
      content: 'Cache reads from redis.',
      tags: ['service'],
      category: 'reference',
      sources: ['raw/cache.md'],
      relations: [{ rel: 'DEPENDS_ON', to: 'redis', evidence: 'Cache reads from redis', since: '2026-04-01' }],
    });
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

  it('traverses two hops and cites the evidence of each hop', () => {
    const text = runWikiGraph(tempDir, { op: 'traverse', from: 'alice', hops: 2 });

    expect(text).toContain('alice.md -[CONTRIBUTED_TO]-> billing.md');
    expect(text).toContain('Alice wrote the billing retry logic');
    expect(text).toContain('billing.md -[DEPENDS_ON]-> db.md');
    expect(text).toContain('Billing calls the db for every retry');
  });

  it('rejects more than two hops, with the reason', () => {
    expect(() => runWikiGraph(tempDir, { op: 'traverse', from: 'alice', hops: 3 })).toThrow(/hops must be 1 or 2/);
  });

  it('returns the path between two pages', () => {
    const text = runWikiGraph(tempDir, { op: 'path', from: 'alice', to: 'db' });

    expect(text).toContain('alice.md -[CONTRIBUTED_TO]-> billing.md');
    expect(text).toContain('billing.md -[DEPENDS_ON]-> db.md');
  });

  it('lists the pages that point at billing, including through a relation', () => {
    expect(runWikiGraph(tempDir, { op: 'backlinks', node: 'billing' })).toContain('alice.md');
  });

  it('lists a [[wikilink]] as a link line in backlinks, next to the relations', () => {
    writePage(tempDir, {
      filename: 'carol.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Carol', tags: ['person'], links: ['billing.md'] },
      content: '\n# Carol\n\nCarol reads [[billing]] every day.\n',
    });

    expect(runWikiGraph(tempDir, { op: 'backlinks', node: 'billing' })).toContain('link carol.md -> billing.md');
  });

  it('lists the inbound and outbound relations of a page in neighbors', () => {
    const text = runWikiGraph(tempDir, { op: 'neighbors', node: 'billing' });

    expect(text).toContain('out  billing.md -[DEPENDS_ON]-> db.md');
    expect(text).toContain('in   alice.md -[CONTRIBUTED_TO]-> billing.md');
  });

  it('reports no path when the target is out of reach within two hops', () => {
    expect(runWikiGraph(tempDir, { op: 'path', from: 'db', to: 'alice' })).toBe('no path within 2 hops');
  });

  it('names the page that is not in the graph', () => {
    expect(() => runWikiGraph(tempDir, { op: 'neighbors', node: 'nope' })).toThrow('page not found: nope');
  });

  it('lists only the relations since the given date in timeline', () => {
    const text = runWikiGraph(tempDir, { op: 'timeline', since: '2026-03-01' });

    expect(text).toContain('alice.md -[CONTRIBUTED_TO]-> billing.md');
    expect(text).toContain('cache.md -[DEPENDS_ON]-> redis.md');
    expect(text).not.toContain('billing.md -[DEPENDS_ON]-> db.md');
  });

  it('drops the edges of a deleted page', () => {
    deletePage(tempDir, 'alice.md');

    expect(runWikiGraph(tempDir, { op: 'backlinks', node: 'billing' })).not.toContain('alice.md');
  });

  it('hides a relation whose evidence sentence was removed, unless includeStale is set', () => {
    const alice = readPage(tempDir, 'alice.md')!;
    writePage(tempDir, { ...alice, content: '\n# Alice\n\nAlice reviews the cache.\n' });

    expect(runWikiGraph(tempDir, { op: 'traverse', from: 'alice', hops: 1 })).not.toContain('billing.md');
    expect(runWikiGraph(tempDir, { op: 'traverse', from: 'alice', hops: 1, includeStale: true })).toContain('billing.md');
  });

  it('lists relations by since, ascending', () => {
    const text = runWikiGraph(tempDir, { op: 'timeline' });
    const order = ['billing.md -[DEPENDS_ON]-> db.md', 'alice.md -[CONTRIBUTED_TO]-> billing.md', 'cache.md -[DEPENDS_ON]-> redis.md']
      .map(line => text.indexOf(line));

    expect(order.every(index => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('reports two connected components for two disjoint pairs of relations', () => {
    const text = runWikiGraph(tempDir, { op: 'communities' });

    expect(text.split('\n').filter(line => line.startsWith('community '))).toHaveLength(2);
  });

  it('exports GraphML with one node per page and one edge per relation', () => {
    const text = runWikiGraph(tempDir, { op: 'export', format: 'graphml' });
    const file = path.join(tempDir, '.omc', 'wiki', 'graph.graphml');
    const xml = readFileSync(file, 'utf-8');

    expect(text).toBe(`exported ${Buffer.byteLength(xml, 'utf-8')} bytes to ${file}`);
    expect(xml.startsWith('<?xml')).toBe(true);
    expect(xml.match(/<node /g)).toHaveLength(5);
    expect(xml.match(/<edge /g)).toHaveLength(3);
  });

  it('escapes the markup characters of evidence in GraphML, so the file stays valid XML', () => {
    const evidence = 'Quote & <b> "q" \'z\'';
    writePage(tempDir, {
      filename: 'quote.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        title: 'Quote',
        relations: [{ rel: 'DEPENDS_ON', to: 'db.md', source: 'raw/quote.md', evidence }],
      },
      content: `\n# Quote\n\n${evidence}.\n`,
    });

    runWikiGraph(tempDir, { op: 'export', format: 'graphml' });
    const xml = readFileSync(path.join(tempDir, '.omc', 'wiki', 'graph.graphml'), 'utf-8');

    expect(xml).toContain('Quote &amp; &lt;b&gt; &quot;q&quot; &apos;z&apos;');
    expect(xml).not.toContain('Quote & <b>');
  });

  it('replaces the control characters that XML 1.0 forbids, so the GraphML file still parses', () => {
    // Pasted terminal output: the ESC of an ANSI colour code is not allowed in XML 1.0, even as a character reference.
    const evidence = 'Pasted \u001b[31mred\u001b[0m output';
    writePage(tempDir, {
      filename: 'quote.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        title: 'Quote',
        relations: [{ rel: 'DEPENDS_ON', to: 'db.md', source: 'raw/quote.md', evidence }],
      },
      content: `\n# Quote\n\n${evidence}.\n`,
    });

    runWikiGraph(tempDir, { op: 'export', format: 'graphml' });
    const xml = readFileSync(path.join(tempDir, '.omc', 'wiki', 'graph.graphml'), 'utf-8');

    expect(xml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
    expect(xml).toContain('Pasted \uFFFD[31mred\uFFFD[0m output');
  });

  it('exports JSON-LD whose context defines the relations, so they survive expansion', () => {
    const text = runWikiGraph(tempDir, { op: 'export', format: 'jsonld' });
    const file = path.join(tempDir, '.omc', 'wiki', 'graph.jsonld');
    const document = JSON.parse(readFileSync(file, 'utf-8'));

    expect(text).toBe(`exported ${Buffer.byteLength(readFileSync(file, 'utf-8'), 'utf-8')} bytes to ${file}`);
    // Relation names are not terms of the context, so the context has to map them: @vocab does that for every name.
    expect(document['@context']['@vocab']).toMatch(/^urn:/);
    const alice = document['@graph'].find((node: { '@id': string }) => node['@id'] === 'alice.md');
    expect(alice.CONTRIBUTED_TO).toEqual([{ '@id': 'billing.md' }]);
  });

  it('writes a large export to a file whole, so it parses, and returns the path', () => {
    for (let i = 0; i < 40; i++) {
      ingestKnowledge(tempDir, {
        title: `Filler page ${i} ${'x'.repeat(120)}`,
        content: `Filler page number ${i}.`,
        tags: ['concept'],
        category: 'reference',
      });
    }

    const text = runWikiGraph(tempDir, { op: 'export', format: 'json' });
    const file = path.join(tempDir, '.omc', 'wiki', 'graph.json');
    const document = JSON.parse(readFileSync(file, 'utf-8'));

    expect(text).toContain(file);
    expect(document.nodes).toHaveLength(45);
    expect(document.edges).toHaveLength(3);
  }, 120_000);

  it('cuts a long text result at a line break and marks the cut', () => {
    const sentences = Array.from({ length: 60 }, (_, i) => `Alice fact ${i} about billing`);
    writePage(tempDir, {
      filename: 'alice.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        title: 'Alice',
        tags: ['person'],
        relations: sentences.map(sentence => ({
          rel: 'CONTRIBUTED_TO',
          to: 'billing.md',
          source: 'raw/facts.md',
          evidence: sentence,
        })),
      },
      content: `\n# Alice\n\n${sentences.map(s => `${s}.`).join('\n')}\n`,
    });

    const text = runWikiGraph(tempDir, { op: 'neighbors', node: 'alice' });
    const marker = '\n[truncated at 4096 bytes]';

    expect(text.endsWith(marker)).toBe(true);
    expect(Buffer.byteLength(text, 'utf-8')).toBeLessThanOrEqual(4096 + marker.length);
    // Every kept line is a whole edge line: each one ends with its closing quote of the evidence.
    const kept = text.slice(0, -marker.length).split('\n');
    expect(kept.length).toBeGreaterThan(1);
    expect(kept.every(line => line.endsWith('"'))).toBe(true);
    expect(text).not.toContain('\uFFFD');
  });

  it('cuts a long multi-byte result between characters, within the byte cap', () => {
    // One edge line of 3-byte characters with no line break before the cut, so the cut falls inside the evidence.
    const evidence = '漢字'.repeat(1000);
    writePage(tempDir, {
      filename: 'alice.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        title: 'Alice',
        tags: ['person'],
        relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/facts.md', evidence }],
      },
      content: `\n# Alice\n\n${evidence}.\n`,
    });

    const text = runWikiGraph(tempDir, { op: 'neighbors', node: 'alice' });
    const marker = '\n[truncated at 4096 bytes]';

    expect(text.endsWith(marker)).toBe(true);
    expect(Buffer.byteLength(text, 'utf-8')).toBeLessThanOrEqual(4096 + marker.length);
    expect(text).not.toContain('\uFFFD');
  });
});

describe('wiki_graph after a withdraw, a correct or a merge (OMC_WIKI_HISTORY=1)', () => {
  const SCHEMA_TEXT = [
    '# Wiki Schema', '', '## Relations', '', '| Relation | From (tag) | To (tag) | Notes |', '|---|---|---|---|', '| CONTRIBUTED_TO | person | service | |', '',
  ].join('\n');
  const EVIDENCE = 'Alice wrote the billing retry logic';
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGraph: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-lifecycle-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGraph = process.env.OMC_WIKI_GRAPH;
    previousHistory = process.env.OMC_WIKI_HISTORY;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_GRAPH = '1';
    process.env.OMC_WIKI_HISTORY = '1';
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), SCHEMA_TEXT);
    writePage(tempDir, {
      filename: 'billing.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Billing', tags: ['service'] },
      content: '\n# Billing\n\nBilling service.\n',
    });
    writePage(tempDir, {
      filename: 'alice.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/retry.md', evidence: EVIDENCE }],
      },
      content: `\n# Alice\n\n${EVIDENCE}.\n`,
    });
    expect(runWikiGraph(tempDir, { op: 'neighbors', node: 'billing.md' })).toContain('in   alice.md -[CONTRIBUTED_TO]-> billing.md');
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousGraph === undefined) delete process.env.OMC_WIKI_GRAPH;
    else process.env.OMC_WIKI_GRAPH = previousGraph;
    if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
    else process.env.OMC_WIKI_HISTORY = previousHistory;
  });

  it('keeps the relations of a merge in wiki_graph, with quotes that are in the content, and lint finds none dead', () => {
    writePage(tempDir, {
      filename: 'billing-old.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        title: 'Billing Old',
        tags: ['service'],
        relations: [{ rel: 'CONTRIBUTED_TO', to: 'alice.md', source: 'raw/old.md', evidence: 'Alice runs the old stack' }],
      },
      content: '\n# Billing Old\n\nAlice runs the old stack.\n',
    });
    writePage(tempDir, {
      filename: 'ana.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        title: 'Ana',
        tags: ['person'],
        relations: [{ rel: 'CONTRIBUTED_TO', to: 'billing-old.md', source: 'raw/ana.md', evidence: 'Ana runs [[Billing Old]] nightly' }],
      },
      content: '\n# Ana\n\nAna runs [[Billing Old]] nightly.\n',
    });

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'billing.md',
      other: 'billing-old.md',
      requestId: 'req-merge-graph-edges',
      reason: 'same service',
    });

    const neighbors = runWikiGraph(tempDir, { op: 'neighbors', node: 'billing.md' });
    expect(neighbors).toContain('out  billing.md -[CONTRIBUTED_TO]-> alice.md | source: raw/old.md | evidence: "Alice runs the old stack"');
    expect(neighbors).toContain('in   ana.md -[CONTRIBUTED_TO]-> billing.md | source: raw/ana.md | evidence: "Ana runs [[Billing]] nightly"');
    expect(lintWiki(tempDir).issues.filter(issue => issue.type === 'relation-dead')).toEqual([]);
  });

  it('serves no relation of a withdrawn page in wiki_graph or in the audit relations', () => {
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'alice.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-graph',
      reason: 'wrong source',
    });

    expect(runWikiGraph(tempDir, { op: 'neighbors', node: 'billing.md' })).toBe('no relations');
    expect(liveRelations(tempDir)).toEqual([]);
  });

  it('serves no frontmatter relation that leads to a withdrawn page', () => {
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'billing.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-target',
      reason: 'service never existed',
    });

    expect(runWikiGraph(tempDir, { op: 'neighbors', node: 'alice.md' })).toBe('no relations');
    expect(liveRelations(tempDir)).toEqual([]);
  });

  it('serves no relation of a page that a correct replaced, and the replacement carries none', () => {
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'alice.md',
      title: 'Alice Smith',
      content: 'Alice Smith wrote the retry logic.',
      expectedRevision: 1,
      requestId: 'req-correct-graph',
      reason: 'name fix',
    });

    expect(runWikiGraph(tempDir, { op: 'neighbors', node: 'billing.md' })).toBe('no relations');
    expect(liveRelations(tempDir)).toEqual([]);
  });
});

describe('wiki_graph tool registration', () => {
  it.each(['wiki_graph', 'wiki_relation_audit', 'wiki_merge'])('lists %s only when OMC_WIKI_GRAPH=1', (name) => {
    const names = (env: Record<string, string>) =>
      buildListToolsResponse(undefined, buildAllTools(env)).tools.map(tool => tool.name);

    expect(names({})).not.toContain(name);
    expect(names({ OMC_WIKI_GRAPH: '1' })).toContain(name);
  });
});

describe('wiki_relation_audit (sub-step f)', () => {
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

  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGraph: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-audit-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_GRAPH = '1';
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), SCHEMA_TEXT);

    // 60 relations from one page to one target, each with its own evidence sentence.
    const sentences = Array.from({ length: 60 }, (_, i) => `Alice fact ${i} about billing`);
    writePage(tempDir, {
      filename: 'billing.md',
      frontmatter: frontmatter('Billing', ['service']),
      content: '\n# Billing\n',
    });
    writePage(tempDir, {
      filename: 'alice.md',
      frontmatter: {
        ...frontmatter('Alice', ['person']),
        relations: sentences.map(sentence => ({
          rel: 'CONTRIBUTED_TO',
          to: 'billing.md',
          source: 'raw/facts.md',
          evidence: sentence,
        })),
      },
      content: `\n# Alice\n\n${sentences.map(s => `${s}.`).join('\n')}\n`,
    });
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

  function frontmatter(title: string, tags: string[]) {
    return {
      title,
      tags,
      created: '2026-01-01T00:00:00.000Z',
      updated: '2026-01-01T00:00:00.000Z',
      sources: [],
      links: [],
      category: 'reference' as const,
      confidence: 'medium' as const,
      schemaVersion: WIKI_SCHEMA_VERSION,
    };
  }

  /** Sample ids in the order the audit printed them. */
  function sampleIds(text: string): string[] {
    return text.split('\n').filter(line => /^[0-9a-f]{12} /.test(line)).map(line => line.split(' ')[0]);
  }

  function verdictsWith(ids: string[], correctCount: number) {
    return ids.map((id, i) => ({ id, correct: i < correctCount }));
  }

  it('samples 50 of the 60 relations, the same way every time', () => {
    const first = runWikiRelationAudit(tempDir, {});
    const second = runWikiRelationAudit(tempDir, {});

    expect(sampleIds(first)).toHaveLength(50);
    expect(new Set(sampleIds(first)).size).toBe(50);
    expect(sampleIds(second)).toEqual(sampleIds(first));
  });

  it('reports 26 of 29 as below target, though the rounded percentage is 90', () => {
    const sentences = Array.from({ length: 29 }, (_, i) => `Alice fact ${i} about billing`);
    writePage(tempDir, {
      filename: 'alice.md',
      frontmatter: {
        ...frontmatter('Alice', ['person']),
        relations: sentences.map(sentence => ({
          rel: 'CONTRIBUTED_TO',
          to: 'billing.md',
          source: 'raw/facts.md',
          evidence: sentence,
        })),
      },
      content: `\n# Alice\n\n${sentences.map(s => `${s}.`).join('\n')}\n`,
    });
    const ids = sampleIds(runWikiRelationAudit(tempDir, {}));
    expect(ids).toHaveLength(29);

    const text = runWikiRelationAudit(tempDir, { verdicts: verdictsWith(ids, 26) });

    expect(text).toContain('26/29 correct (89%), below target');
    expect(readLog(tempDir)).toContain('26/29 correct (89%)');
  });

  it('counts 90% exactly as on target, with no warning', () => {
    const ids = sampleIds(runWikiRelationAudit(tempDir, {}));

    const text = runWikiRelationAudit(tempDir, { verdicts: verdictsWith(ids, 45) });

    expect(text).toContain('45/50 correct (90%)');
    expect(text).not.toContain('below target');
  });

  it('records a passing audit (92%) in log.md without a warning', () => {
    const ids = sampleIds(runWikiRelationAudit(tempDir, {}));

    const text = runWikiRelationAudit(tempDir, { verdicts: verdictsWith(ids, 46) });

    expect(text).toContain('46/50 correct (92%)');
    expect(text).not.toContain('below target');
    expect(readLog(tempDir)).toContain('46/50 correct (92%)');
  });

  it('warns below target at 88% and records it in log.md', () => {
    const ids = sampleIds(runWikiRelationAudit(tempDir, {}));

    const text = runWikiRelationAudit(tempDir, { verdicts: verdictsWith(ids, 44) });

    expect(text).toContain('44/50 correct (88%)');
    expect(text).toContain('below target');
    expect(readLog(tempDir)).toContain('44/50 correct (88%)');
  });

  it('refuses a verdict for a relation that is not in the sample', () => {
    const ids = sampleIds(runWikiRelationAudit(tempDir, {}));
    const verdicts = verdictsWith(ids, 50);
    verdicts[0] = { id: 'not-a-sample', correct: true };

    expect(() => runWikiRelationAudit(tempDir, { verdicts })).toThrow(/not in the sample/);
  });

  it('refuses verdicts that leave a sampled relation out, and logs nothing', () => {
    const ids = sampleIds(runWikiRelationAudit(tempDir, {}));
    // Only the correct ones are judged: 5 verdicts for a 50-relation sample must not be logged as a precision.
    const verdicts = verdictsWith(ids, 50).slice(0, 49);

    expect(() => runWikiRelationAudit(tempDir, { verdicts })).toThrow(/must cover every sampled relation/);
    expect(readLog(tempDir)).toBeNull();
  });

  it('refuses a second verdict for the same relation', () => {
    const ids = sampleIds(runWikiRelationAudit(tempDir, {}));
    const verdicts = verdictsWith(ids, 50);
    verdicts[1] = { ...verdicts[0] };

    expect(() => runWikiRelationAudit(tempDir, { verdicts })).toThrow(/duplicate verdict/);
  });

  it('refuses the audit when graph mode is off', () => {
    delete process.env.OMC_WIKI_GRAPH;

    expect(() => runWikiRelationAudit(tempDir, {})).toThrow(/graph mode off/);
    expect(() => runWikiRelationAudit(tempDir, { verdicts: [] })).toThrow(/graph mode off/);
  });

  it('audits nothing when the wiki has no relations, and logs no precision', async () => {
    await fsp.rm(path.join(tempDir, '.omc', 'wiki', 'alice.md'));

    expect(runWikiRelationAudit(tempDir, {})).toBe('No relations to audit.');
    expect(runWikiRelationAudit(tempDir, { verdicts: [] })).toBe('No relations to audit.');
    expect(readLog(tempDir)).toBeNull();
  });
});

describe('wiki_relation_audit with two relations that differ only in source (sub-step f)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGraph: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-dup-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_GRAPH = '1';
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), [
      '# Wiki Schema', '', '## Relations', '', '| Relation | From (tag) | To (tag) | Notes |', '|---|---|---|---|', '| CONTRIBUTED_TO | person | service | |', '',
    ].join('\n'));
    const evidence = 'Alice wrote the billing retry logic';
    writePage(tempDir, {
      filename: 'billing.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Billing', tags: ['service'] },
      content: '\n# Billing\n',
    });
    writePage(tempDir, {
      filename: 'alice.md',
      frontmatter: {
        ...FRONTMATTER_BASE,
        relations: [
          { rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/a.md', evidence },
          { rel: 'CONTRIBUTED_TO', to: 'billing.md', source: 'raw/b.md', evidence },
        ],
      },
      content: `\n# Alice\n\n${evidence}.\n`,
    });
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

  it('lists each relation once with its own id, and the audit completes with a verdict for each', () => {
    const sample = runWikiRelationAudit(tempDir, {});
    const ids = sample.split('\n').filter(line => /^[0-9a-f]{12} /.test(line)).map(line => line.split(' ')[0]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);

    const result = runWikiRelationAudit(tempDir, { verdicts: ids.map(id => ({ id, correct: true })) });
    expect(result).toContain('2/2 correct (100%)');
  });
});

describe('wiki_merge propose (sub-step g)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousGraph: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-graph-merge-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousGraph = process.env.OMC_WIKI_GRAPH;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_GRAPH = '1';
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), [
      '# Wiki Schema', '', '## Relations', '', '| Relation | From (tag) | To (tag) | Notes |', '|---|---|---|---|', '| AFFILIATED_WITH | org | org | |', '',
    ].join('\n'));

    // seu and southeast-university share neighbours ana and ben; acme-a and acme-b share a name but no neighbours.
    const page = (filename: string, title: string, tags: string[], links: string[], aliases?: string[]) =>
      writePage(tempDir, {
        filename,
        frontmatter: {
          title, tags, created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z',
          sources: [], links, category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
          ...(aliases ? { aliases } : {}),
        },
        content: `\n# ${title}\n`,
      });
    page('ana.md', 'Ana', ['person'], []);
    page('ben.md', 'Ben', ['person'], []);
    page('seu.md', 'seu', ['org'], ['ana.md', 'ben.md'], ['SEU']);
    page('southeast-university.md', 'southeast-university', ['org'], ['ana.md', 'ben.md']);
    page('acme-a.md', 'Acme', ['org'], ['ana.md']);
    page('acme-b.md', 'Acme', ['org'], ['ben.md']);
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

  it('proposes the SEU pair with its evidence and a confidence', () => {
    const text = runWikiMerge(tempDir, { op: 'propose' });

    expect(text).toContain('seu.md');
    expect(text).toContain('southeast-university.md');
    expect(text).toContain('alias SEU is a subsequence');
    expect(text).toContain('shared neighbours: ana.md, ben.md');
    expect(text).toContain('confidence: medium');
  });

  it('drops a same-name pair whose neighbours are disjoint', () => {
    const text = runWikiMerge(tempDir, { op: 'propose' });

    expect(text).not.toContain('acme-a.md');
  });

  it('counts a page that links to both candidates as a shared neighbour', () => {
    const page = (filename: string, title: string, tags: string[], links: string[]) =>
      writePage(tempDir, {
        filename,
        frontmatter: {
          title, tags, created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z',
          sources: [], links, category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
        },
        content: `\n# ${title}\n`,
      });
    // Two pages with the same name, each with a different outgoing link; only the directory links to both.
    page('acme-c.md', 'Acme Corp', ['org'], ['ana.md']);
    page('acme-d.md', 'Acme Corp', ['org'], ['ben.md']);
    page('directory.md', 'Directory', ['directory'], ['acme-c.md', 'acme-d.md']);

    const text = runWikiMerge(tempDir, { op: 'propose' });

    expect(text.split('\n').some(line => line.includes('acme-c.md') && line.includes('acme-d.md') && line.includes('shared neighbours: directory.md'))).toBe(true);
  });

  it('proposes a stub that links only to the page it names', () => {
    writePage(tempDir, {
      filename: 'seu-y.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Seu Y', tags: ['org'], aliases: ['SEU'], links: ['southeast-y.md'] },
      content: '\n# Seu Y\n',
    });
    writePage(tempDir, {
      filename: 'southeast-y.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Southeast Y University', tags: ['org'] },
      content: '\n# Southeast Y University\n',
    });

    const text = runWikiMerge(tempDir, { op: 'propose' });

    expect(text.split('\n').some(line => line.includes('seu-y.md') && line.includes('southeast-y.md'))).toBe(true);
  });

  it('proposes a same-name pair with shared neighbours at high confidence', () => {
    writePage(tempDir, {
      filename: 'acme-e.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Acme', tags: ['org'], links: ['ana.md'] },
      content: '\n# Acme\n',
    });
    writePage(tempDir, {
      filename: 'acme-f.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Acme', tags: ['org'], links: ['ana.md'] },
      content: '\n# Acme\n',
    });

    const text = runWikiMerge(tempDir, { op: 'propose' });

    expect(text.split('\n').some(line => line.includes('acme-e.md') && line.includes('acme-f.md') && line.includes('confidence: high'))).toBe(true);
  });

  it('proposes an alias that is only a subsequence of a name, with no neighbours, at low confidence', () => {
    writePage(tempDir, {
      filename: 'seu-x.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Sea Unit', tags: ['org'], aliases: ['SEU'] },
      content: '\n# Sea Unit\n',
    });
    writePage(tempDir, {
      filename: 'southeast-x.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Southeast University X', tags: ['org'] },
      content: '\n# Southeast University X\n',
    });

    const text = runWikiMerge(tempDir, { op: 'propose' });

    expect(text.split('\n').some(line => line.includes('seu-x.md') && line.includes('southeast-x.md') && line.includes('confidence: low'))).toBe(true);
  });

  it('compares non-Latin titles, so two pages with the same Cyrillic title are one name', () => {
    writePage(tempDir, {
      filename: 'moskva-a.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Москва', tags: ['city'] },
      content: '\n# Москва\n',
    });
    writePage(tempDir, {
      filename: 'moskva-b.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Москва', tags: ['city'] },
      content: '\n# Москва\n',
    });

    expect(runWikiMerge(tempDir, { op: 'propose' })).toContain('same name "Москва"');
  });

  it('does not take "C++" and "C#" for one name', () => {
    writePage(tempDir, {
      filename: 'cpp.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'C++', tags: ['language'] },
      content: '\n# C++\n',
    });
    writePage(tempDir, {
      filename: 'csharp.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'C#', tags: ['language'] },
      content: '\n# C#\n',
    });

    const text = runWikiMerge(tempDir, { op: 'propose' });

    expect(text.split('\n').filter(line => line.includes('cpp.md') || line.includes('csharp.md'))).toHaveLength(0);
  });

  it('says so when no two pages share a name, alias or subsequence', () => {
    for (const filename of ['seu.md', 'southeast-university.md', 'acme-a.md', 'acme-b.md']) deletePage(tempDir, filename);

    expect(runWikiMerge(tempDir, { op: 'propose' })).toBe('no merge candidates');
  });

  it('refuses the merge proposals when graph mode is off', () => {
    delete process.env.OMC_WIKI_GRAPH;

    expect(() => runWikiMerge(tempDir, { op: 'propose' })).toThrow(/graph mode off/);
  });

  it('exposes wiki_merge with a propose or apply op and an approval list', () => {
    expect(Object.keys(wikiMergeTool.schema)).toEqual(['op', 'approved', 'workingDirectory']);
  });

  it('refuses apply without an explicit approval', () => {
    expect(() => runWikiMerge(tempDir, { op: 'apply', approved: [] })).toThrow(/not approved/);
  });

  it('refuses apply of an approved pair without OMC_WIKI_HISTORY', () => {
    delete process.env.OMC_WIKI_HISTORY;
    expect(() => runWikiMerge(tempDir, {
      op: 'apply',
      approved: [{ a: 'seu.md', b: 'southeast-university.md' }],
    })).toThrow(/requires OMC_WIKI_HISTORY/);
  });

  it('runs propose when op is left out, and the schema accepts a call without it', async () => {
    expect(z.object(wikiMergeTool.schema).safeParse({ workingDirectory: tempDir }).success).toBe(true);

    const previousCwd = process.cwd();
    process.chdir(tempDir);
    clearWorktreeCache();
    try {
      const result = await wikiMergeTool.handler({ workingDirectory: tempDir });

      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('seu.md');
    } finally {
      process.chdir(previousCwd);
      clearWorktreeCache();
    }
  });

  it('refuses an approved list with a bad pair before the first merge, and merges nothing', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    try {
      expect(() => runWikiMerge(tempDir, {
        op: 'apply',
        approved: [
          { a: 'seu.md', b: 'southeast-university.md' },
          { a: 'acme-a.md', b: 'missing.md' },
        ],
      })).toThrow(/missing\.md/);
      expect(readPage(tempDir, 'southeast-university.md')).not.toBeNull();
      expect(existsSync(path.join(tempDir, '.omc', 'wiki', 'archive', 'southeast-university.md'))).toBe(false);
    } finally {
      delete process.env.OMC_WIKI_HISTORY;
    }
  });

  it('reports the receipt of an approved merge, and an undo with that id restores the archived page', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    try {
      const text = runWikiMerge(tempDir, { op: 'apply', approved: [{ a: 'seu.md', b: 'southeast-university.md' }] });
      const receipt = /receipt (merge-[0-9a-f-]+)\)/.exec(text)?.[1];
      expect(receipt).toBeDefined();

      runWikiLifecycle(tempDir, { action: 'undo', target: receipt!, requestId: 'undo-approved-merge', reason: 'by mistake' });

      expect(readPage(tempDir, 'southeast-university.md')).not.toBeNull();
    } finally {
      delete process.env.OMC_WIKI_HISTORY;
    }
  });

  it('refuses a repeated apply of a merged pair and changes nothing', () => {
    process.env.OMC_WIKI_HISTORY = '1';
    try {
      runWikiMerge(tempDir, { op: 'apply', approved: [{ a: 'seu.md', b: 'southeast-university.md' }] });
      const before = JSON.stringify(readPage(tempDir, 'seu.md'));

      expect(() => runWikiMerge(tempDir, { op: 'apply', approved: [{ a: 'seu.md', b: 'southeast-university.md' }] }))
        .toThrow(/southeast-university\.md/);

      expect(JSON.stringify(readPage(tempDir, 'seu.md'))).toBe(before);
    } finally {
      delete process.env.OMC_WIKI_HISTORY;
    }
  });

  it('wiki_merge apply with the switch off returns an error and changes no page', async () => {
    delete process.env.OMC_WIKI_HISTORY;

    const previousCwd = process.cwd();
    process.chdir(tempDir);
    clearWorktreeCache();
    try {
      const result = await wikiMergeTool.handler({
        op: 'apply',
        approved: [{ a: 'seu.md', b: 'southeast-university.md' }],
        workingDirectory: tempDir,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('OMC_WIKI_HISTORY=1');
      expect(readPage(tempDir, 'southeast-university.md')).not.toBeNull();
      expect(existsSync(path.join(tempDir, '.omc', 'wiki', 'archive'))).toBe(false);
    } finally {
      process.chdir(previousCwd);
      clearWorktreeCache();
    }
  });

  it('merges an approved pair when OMC_WIKI_HISTORY is set, archiving the second page into the first', () => {
    const previousHistory = process.env.OMC_WIKI_HISTORY;
    process.env.OMC_WIKI_HISTORY = '1';
    try {
      const text = runWikiMerge(tempDir, {
        op: 'apply',
        approved: [{ a: 'seu.md', b: 'southeast-university.md' }],
      });

      expect(text).toContain('southeast-university.md');
      expect(readPage(tempDir, 'southeast-university.md')).toBeNull();
      expect(existsSync(path.join(tempDir, '.omc', 'wiki', 'archive', 'southeast-university.md'))).toBe(true);
      expect(readPage(tempDir, 'seu.md')?.frontmatter.merged_from).toEqual(['southeast-university.md']);
    } finally {
      if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
      else process.env.OMC_WIKI_HISTORY = previousHistory;
    }
  });
});

describe('wiki skill graph reference (sub-step h)', () => {
  it('surfaces graph.md as a bundled resource of the wiki skill, with a rule to read it only on request', () => {
    const template = getBuiltinSkill('wiki')?.template ?? '';

    expect(template).toContain('graph.md');
    expect(template).toMatch(/only when the user asks for (a )?graph/i);
  });
});

describe('explicit relations: one-step neighbours and the relation vocabulary', () => {
  let tempDir: string;
  let saved: Record<string, string | undefined>;
  const KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_WIKI_GRAPH', 'OMC_WIKI_HISTORY'] as const;

  beforeEach(async () => {
    saved = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
    tempDir = realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-explicit-relations-')));
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_HOME = path.join(tempDir, 'omc-home');
    // Explicit relations must work with the graph switch off.
    delete process.env.OMC_WIKI_GRAPH;
    delete process.env.OMC_WIKI_HISTORY;
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  function writeLinked(filename: string, title: string, relations: WikiRelation[]): void {
    writePage(tempDir, {
      filename,
      frontmatter: { ...FRONTMATTER_BASE, title, tags: ['decision'], relations },
      content: `\n# ${title}\nevidence for ${filename}\n`,
    });
  }

  it('neighborsOf returns the live relations one step from a page, in either direction', () => {
    writeLinked('a.md', 'A', [{ rel: 'CAUSES', to: 'b.md', source: 'memory_entry', evidence: 'evidence for a.md' }]);
    writeLinked('b.md', 'B', [{ rel: 'DEPENDS_ON', to: 'd.md', source: 'memory_entry', evidence: 'evidence for b.md' }]);
    writeLinked('c.md', 'C', [{ rel: 'SUPPORTS', to: 'a.md', source: 'memory_entry', evidence: 'evidence for c.md' }]);
    writeLinked('d.md', 'D', []);

    const around = neighborsOf(tempDir, 'a.md').map(e => `${e.from} ${e.rel} ${e.to}`).sort();
    expect(around).toEqual(['a.md CAUSES b.md', 'c.md SUPPORTS a.md']);
    // b.md -> d.md is two steps from a.md, so it is not a neighbour of a.md.
    expect(neighborsOf(tempDir, 'd.md').map(e => `${e.from} ${e.rel} ${e.to}`)).toEqual(['b.md DEPENDS_ON d.md']);
  });

  it('neighborsOf leaves out a relation to a deleted page, and keeps the others', () => {
    writeLinked('a.md', 'A', [{ rel: 'CAUSES', to: 'b.md', source: 'memory_entry', evidence: 'evidence for a.md' }]);
    writeLinked('b.md', 'B', []);
    writeLinked('c.md', 'C', [{ rel: 'SUPPORTS', to: 'a.md', source: 'memory_entry', evidence: 'evidence for c.md' }]);
    expect(neighborsOf(tempDir, 'a.md')).toHaveLength(2);

    expect(deletePage(tempDir, 'b.md')).toBe(true);

    expect(neighborsOf(tempDir, 'a.md').map(e => `${e.from} ${e.rel} ${e.to}`)).toEqual(['c.md SUPPORTS a.md']);
    expect(neighborsOf(tempDir, 'b.md')).toEqual([]);
  });

  it('neighborsOf returns nothing for a page with no relations or no such page', () => {
    writeLinked('a.md', 'A', []);

    expect(neighborsOf(tempDir, 'a.md')).toEqual([]);
    expect(neighborsOf(tempDir, 'missing.md')).toEqual([]);
  });

  it('neighborhoodOf lists each relation once, at the hop it is reached, and a loop ends', () => {
    writeLinked('a.md', 'A', [{ rel: 'CAUSES', to: 'b.md', source: 'memory_entry', evidence: 'evidence for a.md' }]);
    writeLinked('b.md', 'B', [{ rel: 'CAUSES', to: 'c.md', source: 'memory_entry', evidence: 'evidence for b.md' }]);
    writeLinked('c.md', 'C', [{ rel: 'CAUSES', to: 'd.md', source: 'memory_entry', evidence: 'evidence for c.md' }]);
    writeLinked('d.md', 'D', [{ rel: 'CAUSES', to: 'a.md', source: 'memory_entry', evidence: 'evidence for d.md' }]);
    const around = (hops: number) => neighborhoodOf(tempDir, 'a.md', { hops, visible: () => true }).edges
      .map(({ hop, edge }) => `${hop} ${edge.from}>${edge.to}`);

    expect(around(1)).toEqual(['1 a.md>b.md', '1 d.md>a.md']);
    expect(around(2)).toEqual(['1 a.md>b.md', '1 d.md>a.md', '2 b.md>c.md', '2 c.md>d.md']);
    expect(around(3)).toEqual(around(2));
  });

  it('neighborhoodOf neither lists nor walks through a page it does not show', () => {
    writeLinked('a.md', 'A', [{ rel: 'CAUSES', to: 'b.md', source: 'memory_entry', evidence: 'evidence for a.md' }]);
    writeLinked('b.md', 'B', [{ rel: 'CAUSES', to: 'c.md', source: 'memory_entry', evidence: 'evidence for b.md' }]);
    writeLinked('c.md', 'C', []);

    expect(neighborhoodOf(tempDir, 'a.md', { hops: 3, visible: file => file !== 'b.md' })).toEqual({ edges: [], limited: false });
    // The page the query starts from is not checked: its relations still show.
    expect(neighborhoodOf(tempDir, 'a.md', { hops: 2, visible: file => file !== 'a.md' }).edges).toHaveLength(2);
  });

  it('neighborhoodOf cuts the list at NEIGHBOR_LIMIT and says so only when it leaves some out', () => {
    writeLinked('hub.md', 'Hub', []);
    for (let i = 0; i < NEIGHBOR_LIMIT; i++) {
      writeLinked(`spoke-${i}.md`, `Spoke ${i}`, [{ rel: 'SUPPORTS', to: 'hub.md', source: 'memory_entry', evidence: `evidence for spoke-${i}.md` }]);
    }
    const full = neighborhoodOf(tempDir, 'hub.md', { hops: 1, visible: () => true });
    expect(full.edges).toHaveLength(NEIGHBOR_LIMIT);
    expect(full.limited).toBe(false);

    writeLinked('spoke-extra.md', 'Spoke Extra', [{ rel: 'SUPPORTS', to: 'hub.md', source: 'memory_entry', evidence: 'evidence for spoke-extra.md' }]);
    const cut = neighborhoodOf(tempDir, 'hub.md', { hops: 1, visible: () => true });
    expect(cut.edges).toHaveLength(NEIGHBOR_LIMIT);
    expect(cut.limited).toBe(true);
  });

  it('neighborhoodOf refuses a hop count outside 1 to 3', () => {
    writeLinked('a.md', 'A', []);

    expect(() => neighborhoodOf(tempDir, 'a.md', { hops: 0, visible: () => true })).toThrow('hops must be 1 to 3');
    expect(() => neighborhoodOf(tempDir, 'a.md', { hops: 4, visible: () => true })).toThrow('hops must be 1 to 3');
  });

  it('uses the built-in relations when the wiki has no Relations table', () => {
    expect(activeRelationSchema(tempDir).relations.map(r => r.rel)).toEqual(['CAUSES', 'SUPPORTS', 'CONTRADICTS', 'DEPENDS_ON']);
  });

  it('uses the wiki own Relations table instead of the built-in relations when it has a relation', async () => {
    await fsp.mkdir(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), [
      '# Wiki Schema',
      '',
      '## Relations',
      '',
      '| Relation | From (tag) | To (tag) | Notes |',
      '|---|---|---|---|',
      '| CONTRIBUTED_TO | person | service | |',
      '',
    ].join('\n'));

    expect(activeRelationSchema(tempDir)).toEqual({
      relations: [{ rel: 'CONTRIBUTED_TO', from: 'person', to: 'service', notes: '' }],
    });
  });
});

describe('link and unlink refuse a relations line the parser does not read', () => {
  const KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_WIKI_GRAPH'] as const;
  const REASON = 'relations line in page is not valid JSON; fix it by hand';
  const EVIDENCE = 'Alice wrote the billing retry logic';
  const UNREADABLE_FORMS: Array<[string, string[]]> = [
    ['a YAML block list', [
      'relations:',
      '  - rel: CAUSES',
      '    to: billing.md',
      '    source: memory_entry',
      `    evidence: ${EVIDENCE}`,
    ]],
    ['an unquoted flow entry', [
      `relations: [{rel: CAUSES, to: billing.md, source: memory_entry, evidence: ${EVIDENCE}}]`,
    ]],
    ['an entry without source', [
      `relations: [{"rel": "CAUSES", "to": "billing.md", "evidence": "${EVIDENCE}"}]`,
    ]],
  ];

  let tempDir: string;
  let saved: Record<string, string | undefined>;
  let alicePath: string;

  beforeEach(async () => {
    saved = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
    tempDir = realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-relation-refusal-')));
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_HOME = path.join(tempDir, 'omc-home');
    delete process.env.OMC_WIKI_GRAPH;
    writePage(tempDir, {
      filename: 'billing.md',
      frontmatter: { ...FRONTMATTER_BASE, title: 'Billing', tags: ['service'] },
      content: '\n# Billing\n',
    });
    alicePath = path.join(tempDir, '.omc', 'wiki', 'alice.md');
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  function writeAlice(relationLines: string[]): void {
    const text = [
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
      ...relationLines,
      '---',
      '',
      '# Alice',
      EVIDENCE,
      '',
    ].join('\n');
    writeFileSync(alicePath, text);
  }

  for (const [form, relationLines] of UNREADABLE_FORMS) {
    it(`link refuses with the reason and keeps the file byte for byte, for ${form}`, () => {
      writeAlice(relationLines);
      const before = readFileSync(alicePath);

      expect(() => linkPage(tempDir, { page: 'alice.md', rel: 'causes', to: 'billing', evidence: EVIDENCE })).toThrow(REASON);
      expect(readFileSync(alicePath).equals(before)).toBe(true);
    });

    it(`unlink refuses with the same reason and keeps the file byte for byte, for ${form}`, () => {
      writeAlice(relationLines);
      const before = readFileSync(alicePath);

      expect(() => unlinkPage(tempDir, { page: 'alice.md', rel: 'causes', to: 'billing' })).toThrow(REASON);
      expect(readFileSync(alicePath).equals(before)).toBe(true);
    });
  }

  it('link still stores a relation on a page with no relations line', () => {
    writeAlice([]);

    const linked = linkPage(tempDir, { page: 'alice.md', rel: 'causes', to: 'billing', evidence: EVIDENCE });

    expect(linked.added).toBe(true);
    expect(readPage(tempDir, 'alice.md')?.frontmatter.relations).toEqual([
      { rel: 'CAUSES', to: 'billing.md', source: 'memory_entry', evidence: EVIDENCE },
    ]);
  });
});
