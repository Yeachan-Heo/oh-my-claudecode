import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import { existsSync, linkSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { writePageUnsafe, ensureWikiDir, withWikiLock, writeEnvironmentUnsafe, readPage, deletePageUnsafe, deletePage, listPages, resolvePageFilename, getWikiDir, titleToSlug } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';
import type { WikiPage } from '../types.js';
import { writeEnvironmentUnsafe, readPage, deletePageUnsafe, deletePage, listPages, resolvePageFilename, getWikiDir, titleToSlug, deletePage, listPages, resolvePageFilename } from '../storage.js';
import { ingestKnowledge } from '../ingest.js';

function makePage(filename: string): WikiPage {
  return {
    filename,
    frontmatter: {
      title: 'Test', tags: [], created: '2025-01-01T00:00:00.000Z',
      updated: '2025-01-01T00:00:00.000Z', sources: [], links: [],
      category: 'reference', confidence: 'medium', schemaVersion: WIKI_SCHEMA_VERSION,
    },
    content: '\n# Test\n\nContent.\n',
  };
}

// Makes SCHEMA.md, and schema.md name the same file. A case-insensitive file system does that by itself; elsewhere a
// hard link does, and the link is skipped where the lowercase name already exists.
function makeSchemaFile(wikiDir: string): string {
  const schemaPath = path.join(wikiDir, 'SCHEMA.md');
  writeFileSync(schemaPath, '# Wiki Schema\n');
  const alias = path.join(wikiDir, 'schema.md');
  if (!existsSync(alias)) linkSync(schemaPath, alias);
  return schemaPath;
}

describe('writePageUnsafe reserved file guard', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-guard-'));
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

  it('should throw when writing to index.md', () => {
    expect(() => {
      withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('index.md')));
    }).toThrow('Cannot write to reserved wiki file');
  });

  it('should throw when writing to log.md', () => {
    expect(() => {
      withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('log.md')));
    }).toThrow('Cannot write to reserved wiki file');
  });

  it('should allow non-reserved filenames', () => {
    expect(() => {
      withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('auth.md')));
    }).not.toThrow();
  });
  it('should throw when writing to environment.md via writePageUnsafe', () => {
    expect(() => {
      withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('environment.md')));
    }).toThrow('Cannot write to reserved wiki file');
  });

  it('writeEnvironmentUnsafe bypasses the reserved guard for environment.md', () => {
    expect(() => {
      withWikiLock(tempDir, () => writeEnvironmentUnsafe(tempDir, makePage('environment.md')));
    }).not.toThrow();
    expect(readPage(tempDir, 'environment.md')?.frontmatter.title).toBe('Test');
  });

  it.each(['index.md', 'Index.md', 'log.md', 'LOG.md', 'environment.md', 'notes.txt'])('deletePageUnsafe refuses to delete %s', (filename) => {
    const filePath = path.join(getWikiDir(tempDir), filename);
    writeFileSync(filePath, '# keep');
    expect(withWikiLock(tempDir, () => deletePageUnsafe(tempDir, filename))).toBe(false);
    expect(existsSync(filePath)).toBe(true);
  });

  it.each([
    ['Environment', 'Staging env notes'],
    ['Index', 'DB indexing notes'],
    ['Log', 'Logging conventions'],
  ])('ingests a page titled %s', (title, content) => {
    expect(() => ingestKnowledge(tempDir, { title, content, tags: [], category: 'reference' })).not.toThrow();
    expect(readPage(tempDir, titleToSlug(title))?.frontmatter.title).toBe(title);
  });

  it('should throw when writing to SCHEMA.md', () => {
    expect(() => {
      withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('SCHEMA.md')));
    }).toThrow('Cannot write to reserved wiki file: SCHEMA.md');
  });

  it('should allow a schema.md page while no SCHEMA.md exists', () => {
    expect(() => {
      withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('schema.md')));
    }).not.toThrow();
  });

  it('refuses to write to or read a schema.md that is the SCHEMA.md file', () => {
    makeSchemaFile(path.join(tempDir, '.omc', 'wiki'));

    expect(() => {
      withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('schema.md')));
    }).toThrow('Cannot write to reserved wiki file: schema.md');
    expect(readPage(tempDir, 'schema.md')).toBeNull();
  });

  it('ingesting the title Schema leaves an existing SCHEMA.md untouched and saves the page under a hashed name', () => {
    const schemaPath = path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md');
    const schema = '# Wiki Schema\n\n## Relations\n\n| Relation | From (tag) | To (tag) | Notes |\n|---|---|---|---|\n';
    writeFileSync(schemaPath, schema);

    const result = ingestKnowledge(tempDir, {
      title: 'Schema', content: 'A database schema.', tags: [], category: 'reference',
    });
    const slug = resolvePageFilename(tempDir, 'Schema');

    expect(slug).toMatch(/^schema-[0-9a-f]{16}\.md$/);
    expect(result.created).toEqual([slug]);
    expect(readPage(tempDir, slug)?.frontmatter.title).toBe('Schema');
    expect(readFileSync(schemaPath, 'utf-8')).toBe(schema);
  });

  it('keeps an existing schema.md page readable, listed and updatable while no SCHEMA.md exists', () => {
    const legacy = makePage('schema.md');
    legacy.frontmatter.title = 'Schema';
    withWikiLock(tempDir, () => writePageUnsafe(tempDir, legacy));

    expect(listPages(tempDir)).toEqual(['schema.md']);
    expect(readPage(tempDir, 'schema.md')?.frontmatter.title).toBe('Schema');
    expect(resolvePageFilename(tempDir, 'Schema')).toBe('schema.md');

    ingestKnowledge(tempDir, {
      title: 'Schema', content: 'More about schemas.', tags: [], category: 'reference',
    });
    expect(readPage(tempDir, 'schema.md')?.content).toContain('More about schemas.');
  });

  it.runIf(process.platform === 'linux')('lists a schema.md that is its own file beside SCHEMA.md', () => {
    const wikiDir = path.join(tempDir, '.omc', 'wiki');
    writeFileSync(path.join(wikiDir, 'SCHEMA.md'), '# Wiki Schema\n');
    writeFileSync(path.join(wikiDir, 'schema.md'), '# Wiki Schema page\n');

    expect(listPages(tempDir)).toEqual(['schema.md']);
  });

  it('deletePage never deletes the schema, whatever the letter case of the name', () => {
    const schemaPath = makeSchemaFile(path.join(tempDir, '.omc', 'wiki'));

    expect(deletePage(tempDir, 'schema.md')).toBe(false);
    expect(deletePage(tempDir, 'SCHEMA.md')).toBe(false);
    expect(readFileSync(schemaPath, 'utf-8')).toBe('# Wiki Schema\n');
  });

  it('lists no schema file as a page', () => {
    withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('auth.md')));
    makeSchemaFile(path.join(tempDir, '.omc', 'wiki'));

    expect(listPages(tempDir)).toEqual(['auth.md']);
  });
});
