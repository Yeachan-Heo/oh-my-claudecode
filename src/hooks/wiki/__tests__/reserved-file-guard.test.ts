import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { existsSync, writeFileSync } from 'fs';
import { writePageUnsafe, ensureWikiDir, withWikiLock } from '../storage.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';
import type { WikiPage } from '../types.js';
import { writeEnvironmentUnsafe, readPage, deletePageUnsafe, getWikiDir, titleToSlug } from '../storage.js';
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
});
