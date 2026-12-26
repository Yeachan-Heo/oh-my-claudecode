/**
 * Tests for file sources of wiki pages: `file:<path>#sha256:<hex>` in sources, checked when a page is read.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { ingestKnowledge } from '../ingest.js';
import { readPage } from '../storage.js';
import { hashedFilePath, recordFileSources, staleSourceLines } from '../wiki-evidence.js';

describe('wiki file sources', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-file-sources-test-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    await fsp.mkdir(path.join(tempDir, 'docs'));
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'alpha\nbeta\n');
    await fsp.writeFile(path.join(tempDir, 'docs', 'b.md'), 'gamma\n');
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  function ingest(title: string, sources: string[]): void {
    ingestKnowledge(tempDir, { title, content: `${title} body.`, tags: ['test'], category: 'reference', sources });
  }

  function storedSources(slug: string): string[] {
    return readPage(tempDir, slug)!.frontmatter.sources;
  }

  it('stores the sha256 of each readable file source and leaves the others unhashed', () => {
    ingest('Mixed', ['file:docs/a.md', 'file:docs/missing.md', 'session-1']);
    const sources = storedSources('mixed.md');
    expect(sources[0]).toMatch(/^file:docs\/a\.md#sha256:[0-9a-f]{64}$/);
    expect(sources[1]).toBe('file:docs/missing.md');
    expect(sources[2]).toBe('session-1');
  });

  it('reads a CRLF-only change as no change', async () => {
    ingest('Crlf', ['file:docs/a.md']);
    const sources = storedSources('crlf.md');
    expect(staleSourceLines(tempDir, sources)).toEqual([]);
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'alpha\r\nbeta\r\n');
    expect(staleSourceLines(tempDir, sources)).toEqual([]);
  });

  it('names a changed file and a deleted file as separate lines', async () => {
    ingest('Two', ['file:docs/a.md', 'file:docs/b.md']);
    const sources = storedSources('two.md');
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'alpha changed\n');
    await fsp.rm(path.join(tempDir, 'docs', 'b.md'));
    expect(staleSourceLines(tempDir, sources)).toEqual([
      'docs/a.md changed since this note was written; check the note against it',
      'docs/b.md is missing (moved, deleted or outside the project); check the note against it',
    ]);
  });

  it('gives no line for a source without a stored hash, or for a path outside the project', () => {
    expect(staleSourceLines(tempDir, ['file:docs/a.md', 'file:../outside.md', 'session-1'])).toEqual([]);
  });

  it('refreshes the stored hash when the page is ingested again from the file', async () => {
    ingest('Again', ['file:docs/a.md']);
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'changed once\n');
    expect(staleSourceLines(tempDir, storedSources('again.md'))).toHaveLength(1);
    ingest('Again', ['file:docs/a.md']);
    const sources = storedSources('again.md');
    expect(sources.filter(source => hashedFilePath(source) === 'docs/a.md')).toHaveLength(1);
    expect(staleSourceLines(tempDir, sources)).toEqual([]);
  });

  it('records the hash of each readable file source in order', () => {
    const recorded = recordFileSources(tempDir, ['file:docs/a.md', 'file:docs/b.md']);
    expect(recorded.map(hashedFilePath)).toEqual(['docs/a.md', 'docs/b.md']);
  });

  it('refuses to ingest over a page file whose frontmatter does not parse', async () => {
    const pagePath = path.join(tempDir, '.omc', 'wiki', 'hand-written.md');
    await fsp.mkdir(path.dirname(pagePath), { recursive: true });
    await fsp.writeFile(pagePath, 'hand written, no frontmatter\n');
    expect(() => ingest('Hand written', [])).toThrow(/frontmatter is not valid/);
    expect(await fsp.readFile(pagePath, 'utf-8')).toBe('hand written, no frontmatter\n');
  });
});
