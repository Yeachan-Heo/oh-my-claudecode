/**
 * Tests for Wiki Ingest
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, renameSync, writeFileSync } from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { ingestKnowledge } from '../ingest.js';
import { lintWiki } from '../lint.js';
import { getWikiDir, listPages, readPage, readLog, titleToSlug, writePage } from '../storage.js';
import { type WikiIngestInput, WIKI_SCHEMA_VERSION } from '../types.js';

describe('Wiki Ingest', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-ingest-test-'));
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

  describe('create new page', () => {
    it('should create a new page when slug does not exist', () => {
      const result = ingestKnowledge(tempDir, {
        title: 'Auth Architecture',
        content: 'JWT-based authentication flow.',
        tags: ['auth', 'architecture'],
        category: 'architecture',
      });

      expect(result.created).toEqual(['auth-architecture.md']);
      expect(result.updated).toEqual([]);
      expect(result.totalAffected).toBe(1);

      const page = readPage(tempDir, 'auth-architecture.md');
      expect(page).not.toBeNull();
      expect(page!.frontmatter.title).toBe('Auth Architecture');
      expect(page!.frontmatter.tags).toEqual(['auth', 'architecture']);
      expect(page!.frontmatter.category).toBe('architecture');
      expect(page!.frontmatter.confidence).toBe('medium');
      expect(page!.content).toContain('JWT-based authentication flow');
    });

    it('should use provided confidence', () => {
      ingestKnowledge(tempDir, {
        title: 'High Confidence',
        content: 'Very sure about this.',
        tags: ['test'],
        category: 'decision',
        confidence: 'high',
      });

      const page = readPage(tempDir, 'high-confidence.md');
      expect(page!.frontmatter.confidence).toBe('high');
    });

    it('should extract wiki links', () => {
      ingestKnowledge(tempDir, {
        title: 'Linking Page',
        content: 'See [[Auth Architecture]] and [[Database Schema]].',
        tags: ['test'],
        category: 'reference',
      });

      const page = readPage(tempDir, 'linking-page.md');
      expect(page!.frontmatter.links).toContain('auth-architecture.md');
      expect(page!.frontmatter.links).toContain('database-schema.md');
    });

    it('should log the ingest operation', () => {
      ingestKnowledge(tempDir, {
        title: 'Logged Page',
        content: 'Content.',
        tags: ['test'],
        category: 'reference',
      });

      const log = readLog(tempDir);
      expect(log).not.toBeNull();
      expect(log).toContain('ingest');
      expect(log).toContain('Created new page');
    });
  });

  describe('merge into existing page', () => {
    it('should append content to existing page', () => {
      // First ingest
      ingestKnowledge(tempDir, {
        title: 'Merge Target',
        content: 'Original content.',
        tags: ['tag1'],
        category: 'architecture',
      });

      // Second ingest with same slug
      const result = ingestKnowledge(tempDir, {
        title: 'Merge Target',
        content: 'Updated content.',
        tags: ['tag2'],
        category: 'architecture',
      });

      expect(result.created).toEqual([]);
      expect(result.updated).toEqual(['merge-target.md']);

      const page = readPage(tempDir, 'merge-target.md');
      expect(page!.content).toContain('Original content');
      expect(page!.content).toContain('Updated content');
      expect(page!.content).toContain('## Update');
    });

    it('should union tags on merge', () => {
      ingestKnowledge(tempDir, {
        title: 'Tag Test',
        content: 'First.',
        tags: ['a', 'b'],
        category: 'reference',
      });

      ingestKnowledge(tempDir, {
        title: 'Tag Test',
        content: 'Second.',
        tags: ['b', 'c'],
        category: 'reference',
      });

      const page = readPage(tempDir, 'tag-test.md');
      expect(page!.frontmatter.tags).toEqual(expect.arrayContaining(['a', 'b', 'c']));
      expect(page!.frontmatter.tags.length).toBe(3);
    });

    it('should keep higher confidence on merge', () => {
      ingestKnowledge(tempDir, {
        title: 'Confidence',
        content: 'First.',
        tags: ['test'],
        category: 'reference',
        confidence: 'high',
      });

      ingestKnowledge(tempDir, {
        title: 'Confidence',
        content: 'Second.',
        tags: ['test'],
        category: 'reference',
        confidence: 'low',
      });

      const page = readPage(tempDir, 'confidence.md');
      expect(page!.frontmatter.confidence).toBe('high');
    });

    it('should upgrade confidence when new is higher', () => {
      ingestKnowledge(tempDir, {
        title: 'Upgrade',
        content: 'First.',
        tags: ['test'],
        category: 'reference',
        confidence: 'low',
      });

      ingestKnowledge(tempDir, {
        title: 'Upgrade',
        content: 'Second.',
        tags: ['test'],
        category: 'reference',
        confidence: 'high',
      });

      const page = readPage(tempDir, 'upgrade.md');
      expect(page!.frontmatter.confidence).toBe('high');
    });

    it('should append sources on merge', () => {
      ingestKnowledge(tempDir, {
        title: 'Sources',
        content: 'First.',
        tags: ['test'],
        category: 'reference',
        sources: ['session-1'],
      });

      ingestKnowledge(tempDir, {
        title: 'Sources',
        content: 'Second.',
        tags: ['test'],
        category: 'reference',
        sources: ['session-2'],
      });

      const page = readPage(tempDir, 'sources.md');
      expect(page!.frontmatter.sources).toEqual(expect.arrayContaining(['session-1', 'session-2']));
    });
  });

  describe('deduplication', () => {
    it('should deduplicate tags', () => {
      ingestKnowledge(tempDir, {
        title: 'Dedup',
        content: 'Content.',
        tags: ['a', 'a', 'b'],
        category: 'reference',
      });

      const page = readPage(tempDir, 'dedup.md');
      expect(page!.frontmatter.tags).toEqual(['a', 'b']);
    });
  });

  describe('titles with hashed filenames', () => {
    const EXPIRY = 'JWT 만료 정책';
    const ROTATION = 'JWT 서명 키 교체';

    function ingest(title: string, content = `About ${title}.`) {
      return ingestKnowledge(tempDir, { title, content, tags: [], category: 'decision' });
    }

    /** A page as it was saved when only the ASCII part of the title named the file. */
    function writeLegacyPage(filename: string, title: string) {
      writePage(tempDir, {
        filename,
        frontmatter: {
          title, tags: [], created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z',
          sources: [], links: [], category: 'decision', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
        },
        content: `\n# ${title}\n\nLegacy content.\n`,
      });
    }

    it('keeps two titles with the same ASCII part in separate pages', () => {
      const first = ingest(EXPIRY);
      const second = ingest(ROTATION);

      expect(first.created).toEqual([titleToSlug(EXPIRY)]);
      expect(second.created).toEqual([titleToSlug(ROTATION)]);
      expect(listPages(tempDir)).toHaveLength(2);
      expect(readPage(tempDir, second.created[0])!.frontmatter.title).toBe(ROTATION);
      expect(readPage(tempDir, first.created[0])!.content).not.toContain(ROTATION);
    });

    it('keeps long titles that differ after the cut in separate pages', () => {
      const start = 'Authentication and authorization rollout strategy plan';
      ingest(`${start} AN 정책`);
      expect(ingest(`${start} C0 정책`).updated).toEqual([]);
      expect(listPages(tempDir)).toHaveLength(2);
    });

    it('keeps ASCII titles that differ after character 64 in separate pages', () => {
      const prefix = 'Authentication and authorization rollout strategy for enterprise clients';
      const first = ingest(`${prefix} staging`);
      const second = ingest(`${prefix} production`);

      expect(second.created).toHaveLength(1);
      expect(second.created).not.toEqual(first.created);
      expect(ingest(`${prefix.toUpperCase()}: STAGING!`).updated).toEqual(first.created);
      expect(readPage(tempDir, first.created[0])!.content).not.toContain('production');
    });

    it('keeps a truncated filename for its original title and resolves both links', () => {
      const prefix = 'a'.repeat(63);
      const legacy = `${prefix}-.md`;
      const a = `${prefix} b`;
      const b = `${prefix} c`;
      writeLegacyPage(legacy, a);

      expect(ingest(a).updated).toEqual([legacy]);
      expect(ingest(b).created).toEqual([titleToSlug(b)]);
      ingest('Hub', `See [[${a}]] and [[${b}]].`);
      expect(readPage(tempDir, 'hub.md')!.frontmatter.links).toEqual([legacy, titleToSlug(b)]);
    });

    it('merges a repeated title into its page', () => {
      const { created } = ingest(EXPIRY);
      expect(ingest(EXPIRY).updated).toEqual(created);
      expect(listPages(tempDir)).toEqual(created);
    });

    it.each(['Environment 변수 정리', 'Index 설계', 'Log 보관 정책'])(
      'accepts %s, whose ASCII part is a reserved file name',
      (title) => {
        const { created } = ingest(title);
        expect(readPage(tempDir, created[0])!.frontmatter.title).toBe(title);
      },
    );

    it.each([
      ['jwt.md', EXPIRY],
      ['caf-menu.md', 'Café menu'],
    ])('keeps using %s for the title it was saved with', (filename, title) => {
      writeLegacyPage(filename, title);

      const result = ingest(title, 'New content.');

      expect(result).toEqual({ created: [], updated: [filename], totalAffected: 1, unhashed: [], removed: [], missing: [] });
      expect(listPages(tempDir)).toEqual([filename]);
      const page = readPage(tempDir, filename)!;
      expect(page.content).toContain('Legacy content.');
      expect(page.content).toContain('New content.');
    });

    it('leaves a legacy page with another title alone', () => {
      writeLegacyPage('jwt.md', EXPIRY);
      const before = readPage(tempDir, 'jwt.md');

      const { created } = ingest(ROTATION);

      expect(created).toEqual([titleToSlug(ROTATION)]);
      expect(readPage(tempDir, 'jwt.md')).toEqual(before);
    });

    it.each([
      ['environment.md', 'Environment 변수 정리'], // saved before environment.md was reserved
      ['.md', '인증 방식'], // saved before titles without ASCII letters got a hash
    ])('does not go back to %s', (filename, title) => {
      writeLegacyPage('placeholder.md', title);
      renameSync(path.join(getWikiDir(tempDir), 'placeholder.md'), path.join(getWikiDir(tempDir), filename));

      expect(ingest(title).created).toEqual([titleToSlug(title)]);
      expect(readPage(tempDir, filename)!.content).toContain('Legacy content.');
    });

    it('does not take an ASCII-titled page for a legacy page', () => {
      ingest('JWT');
      expect(ingest(EXPIRY).created).toEqual([titleToSlug(EXPIRY)]);
      expect(ingest('JWT').updated).toEqual(['jwt.md']);
    });

    it('links to legacy pages, existing pages and pages created later', () => {
      writeLegacyPage('jwt.md', EXPIRY);
      ingest(ROTATION);
      const { created } = ingest('Auth', `See [[${EXPIRY}]], [[${ROTATION}]] and [[JWT 라이브러리 선택]].`);
      ingest('JWT 라이브러리 선택');

      expect(readPage(tempDir, created[0])!.frontmatter.links).toEqual([
        'jwt.md', titleToSlug(ROTATION), titleToSlug('JWT 라이브러리 선택'),
      ]);
      expect(lintWiki(tempDir).stats.brokenRefCount).toBe(0);
    });

    it('links to a legacy page when merging into another page', () => {
      writeLegacyPage('jwt.md', EXPIRY);
      ingest('Auth');
      ingest('Auth', `See [[${EXPIRY}]].`);
      expect(readPage(tempDir, 'auth.md')!.frontmatter.links).toEqual(['jwt.md']);
    });
  });

  describe('unreadable lists', () => {
    it('keeps the raw lines of unreadable tags, links and sources in the file after an ingest that adds none', () => {
      ingestKnowledge(tempDir, { title: 'Raw Lists', content: 'First fact.', tags: ['test'], category: 'reference' });
      const file = path.join(getWikiDir(tempDir), 'raw-lists.md');
      const text = readFileSync(file, 'utf-8')
        .replace(/^tags: .*$/m, 'tags:\n  key: value')
        .replace(/^sources: .*$/m, 'sources:\n  key: value')
        .replace(/^links: .*$/m, 'links:\n  key: value');
      writeFileSync(file, text);

      ingestKnowledge(tempDir, { title: 'Raw Lists', content: 'Second fact.', tags: [], category: 'reference' });

      const raw = readFileSync(file, 'utf-8');
      expect(raw).toContain('\ntags:\n  key: value\n');
      expect(raw).toContain('\nsources:\n  key: value\n');
      expect(raw).toContain('\nlinks:\n  key: value\n');
    });

    /** Puts a raw block under `key` in the page: a mapping where a list is expected, which this version cannot read. */
    function setUnreadableList(key: string): void {
      const file = path.join(getWikiDir(tempDir), 'raw-lists.md');
      const text = readFileSync(file, 'utf-8');
      const line = new RegExp(`^${key}: .*$`, 'm');
      const raw = `${key}:\n  key: value`;
      writeFileSync(file, line.test(text) ? text.replace(line, raw) : text.replace('\n---\n', `\n${raw}\n---\n`));
    }

    it.each<[string, Partial<WikiIngestInput>]>([
      ['tags', { tags: ['new'] }],
      ['sources', { sources: ['Manual note'] }],
      ['links', { content: 'See [[Other Page]].' }],
      ['aliases', { aliases: ['Raw Alias'] }],
    ])('reports that an ingest replaced the unreadable %s list with new items', (key, change) => {
      ingestKnowledge(tempDir, { title: 'Raw Lists', content: 'First fact.', tags: ['test'], category: 'reference' });
      setUnreadableList(key);

      const result = ingestKnowledge(tempDir, {
        title: 'Raw Lists',
        content: 'Second fact.',
        tags: [],
        category: 'reference',
        ...change,
      });

      expect(result.warning).toContain(`unreadable ${key} replaced by this ingest`);
      expect(readFileSync(path.join(getWikiDir(tempDir), 'raw-lists.md'), 'utf-8')).not.toContain(`${key}:\n  key: value`);
    });

    it('gives no warning when an ingest adds nothing to an unreadable list', () => {
      ingestKnowledge(tempDir, { title: 'Raw Lists', content: 'First fact.', tags: ['test'], category: 'reference' });
      setUnreadableList('tags');

      const result = ingestKnowledge(tempDir, { title: 'Raw Lists', content: 'Second fact.', tags: [], category: 'reference' });

      expect(result.warning).toBeUndefined();
    });

    it('gives no warning when an ingest fills a tags key that has no value', () => {
      // Without the change an empty key is an unreadable list, so this ingest would warn about it.
      ingestKnowledge(tempDir, { title: 'Raw Lists', content: 'First fact.', tags: ['test'], category: 'reference' });
      const file = path.join(getWikiDir(tempDir), 'raw-lists.md');
      writeFileSync(file, readFileSync(file, 'utf-8').replace(/^tags: .*$/m, 'tags:'));

      const result = ingestKnowledge(tempDir, { title: 'Raw Lists', content: 'Second fact.', tags: ['new'], category: 'reference' });

      expect(result.warning).toBeUndefined();
      expect(readPage(tempDir, 'raw-lists.md')?.frontmatter.tags).toEqual(['new']);
    });
  });
});
