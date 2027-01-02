/**
 * Tests for Wiki Lint
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { lintWiki } from '../lint.js';
import { ANY_TAG } from '../relations.js';
import { deletePage, ensureWikiDir, getWikiDir, titleToSlug, writePage } from '../storage.js';
import { ingestKnowledge } from '../ingest.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';
import type { WikiPage } from '../types.js';
import { recordFeedback } from '../../memory-utility/record.js';

function makePage(filename: string, opts: {
  title?: string;
  tags?: string[];
  category?: string;
  confidence?: string;
  links?: string[];
  updated?: string;
  content?: string;
} = {}): WikiPage {
  return {
    filename,
    frontmatter: {
      title: opts.title || filename.replace('.md', ''),
      tags: opts.tags || [],
      created: '2025-01-01T00:00:00.000Z',
      updated: opts.updated || new Date().toISOString(),
      sources: [],
      links: opts.links || [],
      category: (opts.category || 'reference') as WikiPage['frontmatter']['category'],
      confidence: (opts.confidence || 'medium') as WikiPage['frontmatter']['confidence'],
      schemaVersion: WIKI_SCHEMA_VERSION,
    },
    content: opts.content || `\n# ${opts.title || filename}\n\nContent.\n`,
  };
}

describe('Wiki Lint', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-lint-test-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    ensureWikiDir(tempDir);
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  it('should return no issues for empty wiki', () => {
    const report = lintWiki(tempDir);
    expect(report.issues).toEqual([]);
    expect(report.stats.totalPages).toBe(0);
  });

  describe('orphan detection', () => {
    it('should detect orphan pages (no incoming links)', () => {
      writePage(tempDir, makePage('orphan.md', { title: 'Orphan Page' }));

      const report = lintWiki(tempDir);
      expect(report.stats.orphanCount).toBeGreaterThanOrEqual(1);
      const orphanIssue = report.issues.find(i => i.type === 'orphan' && i.page === 'orphan.md');
      expect(orphanIssue).toBeDefined();
    });

    it('should not flag pages with incoming links as orphans', () => {
      writePage(tempDir, makePage('target.md', { title: 'Target' }));
      writePage(tempDir, makePage('source.md', { title: 'Source', links: ['target.md'] }));

      const report = lintWiki(tempDir);
      const targetOrphan = report.issues.find(i => i.type === 'orphan' && i.page === 'target.md');
      expect(targetOrphan).toBeUndefined();
    });
  });

  describe('stale detection', () => {
    it('should detect stale pages', () => {
      const oldDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString(); // 60 days ago
      writePage(tempDir, makePage('stale.md', { title: 'Stale', updated: oldDate }));

      const report = lintWiki(tempDir);
      expect(report.stats.staleCount).toBeGreaterThanOrEqual(1);
    });

    it('should not flag recent pages as stale', () => {
      writePage(tempDir, makePage('fresh.md', { title: 'Fresh', updated: new Date().toISOString() }));

      const report = lintWiki(tempDir);
      const staleIssue = report.issues.find(i => i.type === 'stale' && i.page === 'fresh.md');
      expect(staleIssue).toBeUndefined();
    });
  });

  describe('broken cross-references', () => {
    it('should detect links to non-existent pages', () => {
      writePage(tempDir, makePage('linker.md', {
        title: 'Linker',
        links: ['non-existent.md'],
      }));

      const report = lintWiki(tempDir);
      expect(report.stats.brokenRefCount).toBeGreaterThanOrEqual(1);
      const brokenRef = report.issues.find(i => i.type === 'broken-ref');
      expect(brokenRef).toBeDefined();
      expect(brokenRef!.message).toContain('non-existent.md');
    });

    it('should not flag valid links', () => {
      writePage(tempDir, makePage('target.md', { title: 'Target' }));
      writePage(tempDir, makePage('source.md', { title: 'Source', links: ['target.md'] }));

      const report = lintWiki(tempDir);
      expect(report.stats.brokenRefCount).toBe(0);
    });
  });

  describe('links stored under the legacy name of a mixed title', () => {
    const EXPIRY = 'JWT 만료 정책';
    const ROTATION = 'JWT 서명 키 교체';

    /** A page that was saved with legacy link names. */
    function writeSource(content: string, links: string[]) {
      writePage(tempDir, makePage('source.md', { title: 'Source', content, links }));
    }
    const ingest = (title: string, content = 'Content.') =>
      ingestKnowledge(tempDir, { title, content, tags: [], category: 'reference' });

    function linkIssues() {
      const { issues } = lintWiki(tempDir);
      return {
        broken: issues.filter(i => i.type === 'broken-ref').map(i => i.message),
        orphans: issues.filter(i => i.type === 'orphan' && i.page !== 'source.md').map(i => i.page),
      };
    }
    const brokenLinkTo = (link: string) => `Broken link to "${link}" from "Source"`;

    it('follows a link to a page that was created later', () => {
      writeSource(`See [[${EXPIRY}]].`, ['jwt.md']);
      expect(linkIssues().broken).toEqual([brokenLinkTo('jwt.md')]);

      ingest(EXPIRY);
      expect(linkIssues()).toEqual({ broken: [], orphans: [] });

      ingest('Source', `Again, see [[${EXPIRY}]].`);
      expect(linkIssues()).toEqual({ broken: [], orphans: [] });
    });

    it('follows a link to a legacy page that was deleted and created again', () => {
      writePage(tempDir, makePage('jwt.md', { title: EXPIRY }));
      writeSource(`See [[${EXPIRY}]].`, ['jwt.md']);
      expect(linkIssues()).toEqual({ broken: [], orphans: [] });

      deletePage(tempDir, 'jwt.md');
      expect(ingest(EXPIRY).created).toEqual([titleToSlug(EXPIRY)]);
      expect(linkIssues()).toEqual({ broken: [], orphans: [] });
    });

    it('keeps the link while one of the titles behind it has no page', () => {
      writeSource(`See [[${EXPIRY}]] and [[${ROTATION}]].`, ['jwt.md']);
      ingest(EXPIRY);
      expect(linkIssues()).toEqual({ broken: [brokenLinkTo('jwt.md')], orphans: [] });

      ingest(ROTATION);
      expect(linkIssues()).toEqual({ broken: [], orphans: [] });
    });

    it('keeps the link of an ASCII title with the same name', () => {
      writeSource('See [[API]] and [[API 요금제]].', ['api.md']);
      ingest('API 요금제');
      expect(linkIssues()).toEqual({ broken: [brokenLinkTo('api.md')], orphans: [] });

      ingest('API');
      expect(linkIssues()).toEqual({ broken: [], orphans: [] });
    });

    it('keeps a link to an existing page, whatever its title', () => {
      writePage(tempDir, makePage('jwt.md', { title: 'JWT' }));
      writeSource(`See [[${EXPIRY}]].`, ['jwt.md']);
      expect(linkIssues()).toEqual({ broken: [], orphans: [] });

      ingest(EXPIRY);
      expect(linkIssues()).toEqual({ broken: [], orphans: [] });
    });

    it('keeps links that are only in the frontmatter', () => {
      ingest(EXPIRY);
      writeSource('No links here.', ['jwt.md', 'by-hand.md']);
      expect(linkIssues()).toEqual({
        broken: [brokenLinkTo('jwt.md'), brokenLinkTo('by-hand.md')],
        orphans: [titleToSlug(EXPIRY)],
      });
    });

    it('does not add links that are only in the content', () => {
      writeSource(`See [[${EXPIRY}]].`, []);
      expect(linkIssues().broken).toEqual([]);
    });

    it('does not change the page files', () => {
      writeSource(`See [[${EXPIRY}]].`, ['jwt.md']);
      ingest(EXPIRY);
      const read = () => fs.readFileSync(path.join(getWikiDir(tempDir), 'source.md'), 'utf-8');
      const before = read();
      lintWiki(tempDir);
      expect(read()).toBe(before);
    });
  });

  describe('low confidence', () => {
    it('should flag low confidence pages', () => {
      writePage(tempDir, makePage('low.md', { title: 'Low', confidence: 'low' }));

      const report = lintWiki(tempDir);
      const lowConf = report.issues.find(i => i.type === 'low-confidence');
      expect(lowConf).toBeDefined();
    });
  });

  describe('oversized pages', () => {
    it('should flag pages exceeding max size', () => {
      const bigContent = 'x'.repeat(15_000);
      writePage(tempDir, makePage('big.md', { title: 'Big', content: bigContent }));

      const report = lintWiki(tempDir);
      expect(report.stats.oversizedCount).toBeGreaterThanOrEqual(1);
    });

    it('should not flag normal-sized pages', () => {
      writePage(tempDir, makePage('small.md', { title: 'Small', content: 'Short content.' }));

      const report = lintWiki(tempDir);
      expect(report.stats.oversizedCount).toBe(0);
    });
  });

  describe('structural contradictions', () => {
    it('should detect conflicting confidence in related pages', () => {
      // Slug prefix grouping uses first 2 hyphen-separated segments
      // auth-impl-flow → prefix "auth-impl", auth-impl-tokens → prefix "auth-impl"
      writePage(tempDir, makePage('auth-impl-flow.md', {
        title: 'Auth Impl Flow',
        tags: ['auth'],
        category: 'architecture',
        confidence: 'high',
      }));
      writePage(tempDir, makePage('auth-impl-tokens.md', {
        title: 'Auth Impl Tokens',
        tags: ['auth'],
        category: 'architecture',
        confidence: 'low',
      }));

      const report = lintWiki(tempDir);
      expect(report.stats.contradictionCount).toBeGreaterThanOrEqual(1);
    });

    it('should detect tags appearing in different categories', () => {
      // Same 2-segment prefix: "db-ops" groups these together
      writePage(tempDir, makePage('db-ops-schema.md', {
        title: 'DB Ops Schema',
        tags: ['database'],
        category: 'architecture',
      }));
      writePage(tempDir, makePage('db-ops-debug.md', {
        title: 'DB Ops Debug',
        tags: ['database'],
        category: 'debugging',
      }));

      const report = lintWiki(tempDir);
      const tagContra = report.issues.find(i =>
        i.type === 'structural-contradiction' && i.message.includes('database')
      );
      expect(tagContra).toBeDefined();
    });

    it('groups a 2-word page with its 3-word sibling by slug prefix', () => {
      // "auth-flow.md" and "auth-flow-oauth.md" both have the prefix "auth-flow"
      writePage(tempDir, makePage('auth-flow.md', {
        title: 'Auth Flow',
        tags: ['auth'],
        category: 'architecture',
        confidence: 'high',
      }));
      writePage(tempDir, makePage('auth-flow-oauth.md', {
        title: 'Auth Flow OAuth',
        tags: ['auth'],
        category: 'debugging',
        confidence: 'low',
      }));

      const report = lintWiki(tempDir);
      const confidenceContra = report.issues.find(i =>
        i.type === 'structural-contradiction' && i.message.includes('Conflicting confidence levels')
      );
      expect(confidenceContra).toBeDefined();
    });
  });

  describe('low-utility', () => {
    let previousSwitch: string | undefined;

    beforeEach(() => {
      previousSwitch = process.env.OMC_MEMORY_UTILITY;
      process.env.OMC_MEMORY_UTILITY = '1';
    });

    afterEach(() => {
      if (previousSwitch === undefined) delete process.env.OMC_MEMORY_UTILITY;
      else process.env.OMC_MEMORY_UTILITY = previousSwitch;
    });

    it('reports a page the owner marked outdated, and not a page that was deleted after the verdict', () => {
      writePage(tempDir, makePage('kept.md', { title: 'Kept' }));
      writePage(tempDir, makePage('gone.md', { title: 'Gone' }));
      recordFeedback(tempDir, { id: 'wiki:kept', verdict: 'outdated' });
      recordFeedback(tempDir, { id: 'wiki:gone', verdict: 'outdated' });
      deletePage(tempDir, 'gone.md');

      const issues = lintWiki(tempDir).issues.filter(issue => issue.type === 'low-utility');
      expect(issues.map(issue => issue.page)).toEqual(['kept.md']);
    });
  });

  describe('graph checks with a wildcard domain or range', () => {
    const EVIDENCE = 'Login is rate limited per account';
    let previousGraph: string | undefined;

    beforeEach(() => {
      previousGraph = process.env.OMC_WIKI_GRAPH;
      process.env.OMC_WIKI_GRAPH = '1';
      fs.writeFileSync(path.join(getWikiDir(tempDir), 'SCHEMA.md'), [
        '# Wiki Schema',
        '',
        '## Relations',
        '',
        '| Relation | From (tag) | To (tag) | Notes |',
        '|---|---|---|---|',
        `| MENTIONS | ${ANY_TAG} | ${ANY_TAG} | any page |`,
        `| LINKS_TO | person | ${ANY_TAG} | any target |`,
        '| CONTRIBUTED_TO | person | service | |',
        '',
      ].join('\n'));
    });

    afterEach(() => {
      if (previousGraph === undefined) delete process.env.OMC_WIKI_GRAPH;
      else process.env.OMC_WIKI_GRAPH = previousGraph;
    });

    /** Alice states the relation with the evidence in her content; billing is untagged. */
    function writeAliceWith(rel: string, tags: string[]): void {
      const alice = makePage('alice.md', { title: 'Alice', tags, content: `\n# Alice\n\n${EVIDENCE}.\n` });
      writePage(tempDir, {
        ...alice,
        frontmatter: {
          ...alice.frontmatter,
          relations: [{ rel, to: 'billing.md', source: 'raw/x.md', evidence: EVIDENCE }],
        },
      });
      writePage(tempDir, makePage('billing.md', { title: 'Billing' }));
    }

    it('accepts a relation whose domain and range are *', () => {
      writeAliceWith('MENTIONS', []);

      const invalid = lintWiki(tempDir).issues.filter(issue => issue.type === 'relation-invalid');
      expect(invalid).toEqual([]);
    });

    it('accepts a relation whose range is * when the domain tag is held', () => {
      writeAliceWith('LINKS_TO', ['person']);

      const invalid = lintWiki(tempDir).issues.filter(issue => issue.type === 'relation-invalid');
      expect(invalid).toEqual([]);
    });

    it('still refuses a typed domain that the page lacks', () => {
      writeAliceWith('CONTRIBUTED_TO', []);

      const invalid = lintWiki(tempDir).issues.filter(issue => issue.type === 'relation-invalid');
      expect(invalid).toHaveLength(1);
      expect(invalid[0].message).toContain('lacks tag person');
    });
  });

  describe('stats summary', () => {
    it('should provide complete stats', () => {
      writePage(tempDir, makePage('page.md', { title: 'Page' }));

      const report = lintWiki(tempDir);
      expect(report.stats).toHaveProperty('totalPages');
      expect(report.stats).toHaveProperty('orphanCount');
      expect(report.stats).toHaveProperty('staleCount');
      expect(report.stats).toHaveProperty('brokenRefCount');
      expect(report.stats).toHaveProperty('lowConfidenceCount');
      expect(report.stats).toHaveProperty('oversizedCount');
      expect(report.stats).toHaveProperty('contradictionCount');
    });
  });
});
