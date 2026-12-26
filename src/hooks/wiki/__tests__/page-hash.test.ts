/**
 * Titles without any ASCII letter or digit are saved as page-<hash>.md.
 * Pages saved before the hash was changed have 8 hex digits in the name.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ingestKnowledge } from '../ingest.js';
import { lintWiki } from '../lint.js';
import { listPages, readPage, resolvePageFilename, titleToSlug, writePage } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

/** Pairs that had the same 8-digit name. */
const OLD_COLLISIONS = [
  ['캐시 위치', '캐시 제거', 'page-487b99d8.md'], // cache location, cache removal
  ['주소 지원', '차이 과금', 'page-6850db20.md'],
  ['类型修饰', '类型别名', 'page-39e8d5b2.md'], // type modifier, type alias
];

describe('titleToSlug for titles without ASCII letters or digits', () => {
  it('uses 16 hex digits of SHA-256', () => {
    expect(titleToSlug('인증 방식')).toBe('page-421d875af6425a66.md');
  });

  it.each(OLD_COLLISIONS)('%s and %s get different slugs', (a, b) => {
    expect(titleToSlug(a)).not.toBe(titleToSlug(b));
  });

  it('gives all two-syllable words of 64 neighboring syllables their own slug', () => {
    const syllables = Array.from({ length: 64 }, (_, i) => String.fromCharCode('가'.charCodeAt(0) + i));
    const slugs = syllables.flatMap(a => syllables.map(b => titleToSlug(a + b)));
    expect(new Set(slugs).size).toBe(64 * 64);
  });

  it('still tells titles apart that differ in punctuation, case, normalization or symbols', () => {
    const titles = [
      '인증 방식', '인증 방식!', '인증-방식', '인증 방식'.normalize('NFD'),
      'Настройка', 'настройка', '🚀', '🔥', '⚠️', '???', '—', '',
    ];
    expect(new Set(titles.map(titleToSlug)).size).toBe(titles.length);
  });

  it.each(['인증 방식', '🚀', '???', ''])('maps the name of "%s" back to itself', (title) => {
    const slug = titleToSlug(title);
    expect(titleToSlug(slug.replace(/\.md$/, ''))).toBe(slug);
  });
});

describe('pages of titles without ASCII letters or digits', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.homedir(), 'wiki-page-hash-test-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  const ingest = (title: string, content = `About ${title}.`) =>
    ingestKnowledge(tempDir, { title, content, tags: [], category: 'reference' });

  function savePage(filename: string, title: string, content = 'Old content.', links: string[] = []) {
    writePage(tempDir, {
      filename,
      frontmatter: {
        title, tags: [], created: '2026-01-01T00:00:00.000Z', updated: new Date().toISOString(),
        sources: [], links, category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content,
    });
  }

  it.each(OLD_COLLISIONS)('keeps %s and %s in separate pages', (a, b) => {
    ingest(a);
    expect(ingest(b).updated).toEqual([]);
    expect(listPages(tempDir).map(f => readPage(tempDir, f)!.frontmatter.title).sort()).toEqual([a, b].sort());
  });

  it.each([
    ['page-569e44af.md', '인증 방식'],
    ['page-018b8997.md', '日本語'],
    ['page-001b0de3.md', '🚀'],
    ['page-0000f45f.md', '???'],
    ['page-00000000.md', ''],
  ])('keeps using %s for "%s"', (filename, title) => {
    savePage(filename, title);

    expect(ingest(title, 'New content.')).toEqual({ created: [], updated: [filename], totalAffected: 1, unhashed: [], removed: [], missing: [] });

    const { content } = readPage(tempDir, filename)!;
    expect(content).toContain('Old content.');
    expect(content).toContain('New content.');
  });

  it.each(OLD_COLLISIONS)('when %s and %s were merged, the first keeps the old file', (a, b, filename) => {
    savePage(filename, a, `Text about ${a}. Text about ${b}.`);
    const before = readPage(tempDir, filename);

    expect(ingest(b).created).toEqual([titleToSlug(b)]);
    expect(readPage(tempDir, filename)).toEqual(before);
    expect(ingest(a).updated).toEqual([filename]);
  });

  it('reads a saved title back exactly, so that its page is found again', () => {
    for (const title of ['"인용" \\ 역슬래시', "'인용'", '줄\n바꿈', ' 앞뒤 공백 ', '콜론: [괄호], #해시']) {
      const slug = titleToSlug(title);
      const { created } = ingest(title);
      expect(created).toEqual([slug]);
      expect(titleToSlug(readPage(tempDir, slug)!.frontmatter.title)).toBe(slug);
    }
  });

  it('links to an old page by its old name', () => {
    savePage('page-569e44af.md', '인증 방식');
    ingest('Hub', 'See [[인증 방식]] and [[page-569e44af]].');
    expect(readPage(tempDir, 'hub.md')!.frontmatter.links).toEqual(['page-569e44af.md']);
  });

  it('follows links stored under the old name', () => {
    const [a, b, filename] = OLD_COLLISIONS[0];
    savePage('hub.md', 'Hub', `See [[${a}]] and [[${b}]].`, [filename]);
    const issues = () => lintWiki(tempDir).issues.filter(i => i.page !== 'hub.md' || i.type === 'broken-ref').map(i => i.message);

    ingest(a);
    expect(issues()).toEqual([`Broken link to "${filename}" from "Hub"`]);
    ingest(b);
    expect(issues()).toEqual([]);
  });

  it('follows links stored as ".md", the name of all these pages in v4.11.0', () => {
    savePage('hub.md', 'Hub', 'See [[인증 방식]].', ['.md']);
    ingest('인증 방식');
    expect(lintWiki(tempDir).stats.brokenRefCount).toBe(0);
  });

  it('does not take the page of another title for an old page', () => {
    ingest('Page 569e44af'); // page-569e44af.md
    expect(resolvePageFilename(tempDir, '인증 방식')).toBe(titleToSlug('인증 방식'));
  });
});
