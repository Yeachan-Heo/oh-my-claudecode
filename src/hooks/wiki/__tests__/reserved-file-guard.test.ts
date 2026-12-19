import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { writePageUnsafe, ensureWikiDir, withWikiLock } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';
import type { WikiPage } from '../types.js';
import { writeEnvironmentUnsafe, readPage, deletePage, listPages } from '../storage.js';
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

  it.each(['SCHEMA.md', 'schema.md', 'Schema.md'])('should throw when writing to %s', (filename) => {
    expect(() => {
      withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage(filename)));
    }).toThrow('Cannot write to reserved wiki file');
  });

  it('ingesting the title Schema leaves an existing SCHEMA.md untouched', () => {
    const schemaPath = path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md');
    const schema = '# Wiki Schema\n\n## Relations\n\n| Relation | From (tag) | To (tag) | Notes |\n|---|---|---|---|\n';
    writeFileSync(schemaPath, schema);

    expect(() => ingestKnowledge(tempDir, {
      title: 'Schema', content: 'A database schema.', tags: [], category: 'reference',
    })).toThrow('Cannot write to reserved wiki file: schema.md');
    expect(readFileSync(schemaPath, 'utf-8')).toBe(schema);
  });

  it('deletePage never deletes the schema, whatever the letter case of the name', () => {
    const schemaPath = path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md');
    writeFileSync(schemaPath, '# Wiki Schema\n');

    expect(deletePage(tempDir, 'schema.md')).toBe(false);
    expect(deletePage(tempDir, 'SCHEMA.md')).toBe(false);
    expect(readFileSync(schemaPath, 'utf-8')).toBe('# Wiki Schema\n');
  });

  it('lists no schema file as a page', () => {
    withWikiLock(tempDir, () => writePageUnsafe(tempDir, makePage('auth.md')));
    writeFileSync(path.join(tempDir, '.omc', 'wiki', 'SCHEMA.md'), '# Wiki Schema\n');
    writeFileSync(path.join(tempDir, '.omc', 'wiki', 'schema.md'), '# Wiki Schema\n');

    expect(listPages(tempDir)).toEqual(['auth.md']);
  });
});
