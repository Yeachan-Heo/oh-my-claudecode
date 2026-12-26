/**
 * Tests for file sources of wiki pages: `file:<path>#sha256:<hex>` in sources, checked when a page is read.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fsp from 'fs/promises';
import { readFileSync, symlinkSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { ingestKnowledge } from '../ingest.js';
import { readPage } from '../storage.js';
import {
  fileSourcePath,
  pageStaleLines,
  recordFileSources,
  staleLinesForPageFile,
  staleSourceChecker,
} from '../wiki-evidence.js';
import { wikiLookupTool, wikiQueryTool, wikiReadTool } from '../../../tools/wiki-tools.js';

describe('wiki file sources', () => {
  let tempDir: string;
  let outsideFile: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-file-sources-test-'));
    outsideFile = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-outside-test-')), 'outside.md');
    await fsp.writeFile(outsideFile, 'outside text\n');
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
    await fsp.rm(path.dirname(outsideFile), { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });

  function ingest(title: string, sources?: string[]) {
    return ingestKnowledge(tempDir, { title, content: `${title} body.`, tags: ['test'], category: 'reference', sources });
  }

  function storedSources(slug: string): string[] {
    return readPage(tempDir, slug)!.frontmatter.sources;
  }

  function checkOf(sources: string[]): string[] {
    return staleSourceChecker(tempDir)(sources);
  }

  it('stores one normalized entry per file, whatever form the path takes', () => {
    ingest('Forms', [
      'file:./docs/a.md',
      'file:docs\\a.md',
      'file:docs/a.md:1-2',
      'file:docs/a.md#L1',
      'file:  docs/a.md',
      `file:${path.join(tempDir, 'docs', 'a.md')}`,
    ]);
    const sources = storedSources('forms.md');
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatch(/^file:docs\/a\.md#sha256:[0-9a-f]{64}$/);
  });

  it('stores a session id as it is and hashes the file sources only', () => {
    ingest('Mixed', ['file:docs/a.md', 'file:docs/missing.md', 'session-1']);
    const sources = storedSources('mixed.md');
    expect(sources[0]).toMatch(/^file:docs\/a\.md#sha256:[0-9a-f]{64}$/);
    expect(sources[1]).toBe('file:docs/missing.md');
    expect(sources[2]).toBe('session-1');
  });

  it('lists in the ingest result the file sources it could not hash', () => {
    const result = ingest('Unhashed', ['file:docs/a.md', 'file:../outside.md', `file:${outsideFile}`]);
    expect(result.unhashed).toEqual(['../outside.md', outsideFile]);
  });

  it.skipIf(process.platform === 'win32')('does not hash a symlink inside the project that points outside it', () => {
    symlinkSync(outsideFile, path.join(tempDir, 'docs', 'link.md'));
    const result = ingest('Link', ['file:docs/link.md']);
    expect(result.unhashed).toEqual(['docs/link.md']);
    expect(storedSources('link.md')).toEqual(['file:docs/link.md']);
    expect(checkOf(storedSources('link.md'))).toEqual([]);
  });

  it('gives a missing line for an outside file with a stored hash, without naming its content', () => {
    const digest = createHash('sha256').update(readFileSync(outsideFile)).digest('hex');
    const lines = checkOf([`file:../outside.md#sha256:${digest}`]);
    expect(lines).toEqual(['../outside.md is missing (moved, deleted or outside the project); check the note against it']);
  });

  it('reads a CRLF-only change and a BOM-only change as no change', async () => {
    ingest('Crlf', ['file:docs/a.md']);
    const sources = storedSources('crlf.md');
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'alpha\r\nbeta\r\n');
    expect(checkOf(sources)).toEqual([]);
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), '\uFEFFalpha\nbeta\n');
    expect(checkOf(sources)).toEqual([]);
  });

  it('hashes a file with a NUL byte as it is, so a CR removed before an LF is a change', async () => {
    writeFileSync(path.join(tempDir, 'docs', 'bin.dat'), Buffer.from([0x61, 0x00, 0x0d, 0x0a]));
    ingest('Binary', ['file:docs/bin.dat']);
    const sources = storedSources('binary.md');
    writeFileSync(path.join(tempDir, 'docs', 'bin.dat'), Buffer.from([0x61, 0x00, 0x0a]));
    expect(checkOf(sources)).toEqual(['docs/bin.dat changed since this note was written; check the note against it']);
  });

  it('removes control characters from the path a line names', () => {
    const digest = createHash('sha256').update('x\n').digest('hex');
    const lines = checkOf([`file:docs/nl\u0001x.md#sha256:${digest}`]);
    expect(lines).toEqual(['docs/nlx.md is missing (moved, deleted or outside the project); check the note against it']);
  });

  it('names a changed file and a deleted file as separate lines', async () => {
    ingest('Two', ['file:docs/a.md', 'file:docs/b.md']);
    const sources = storedSources('two.md');
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'alpha changed\n');
    await fsp.rm(path.join(tempDir, 'docs', 'b.md'));
    expect(checkOf(sources)).toEqual([
      'docs/a.md changed since this note was written; check the note against it',
      'docs/b.md is missing (moved, deleted or outside the project); check the note against it',
    ]);
  });

  it('gives no line for a source without a stored hash', () => {
    expect(checkOf(['file:docs/a.md', 'file:../outside.md', 'session-1'])).toEqual([]);
  });

  it('replaces an unhashed entry when a later ingest finds the file', async () => {
    ingest('Late', ['file:docs/late.md']);
    await fsp.writeFile(path.join(tempDir, 'docs', 'late.md'), 'late\n');
    ingest('Late', ['file:docs/late.md']);
    const sources = storedSources('late.md');
    expect(sources.filter(source => fileSourcePath(source) === 'docs/late.md')).toHaveLength(1);
    expect(sources.some(source => /^file:docs\/late\.md#sha256:/.test(source))).toBe(true);
    expect(checkOf(sources)).toEqual([]);
  });

  it('drops a file source whose file is gone when a later ingest names a new file', async () => {
    ingest('Gone', ['file:docs/a.md', 'file:docs/b.md']);
    await fsp.rm(path.join(tempDir, 'docs', 'b.md'));
    ingest('Gone', ['file:docs/a.md']);
    expect(storedSources('gone.md').map(fileSourcePath)).toEqual(['docs/a.md']);
  });

  it('keeps a file source whose file is gone when the later ingest names no file', async () => {
    ingest('Keep', ['file:docs/b.md']);
    await fsp.rm(path.join(tempDir, 'docs', 'b.md'));
    ingestKnowledge(tempDir, { title: 'Keep', content: 'more text.', tags: ['test'], category: 'reference' });
    expect(storedSources('keep.md').map(fileSourcePath)).toEqual(['docs/b.md']);
    expect(checkOf(storedSources('keep.md'))).toEqual([
      'docs/b.md is missing (moved, deleted or outside the project); check the note against it',
    ]);
  });

  it('refreshes the stored hash when the page is ingested again from the file', async () => {
    ingest('Again', ['file:docs/a.md']);
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'changed once\n');
    expect(checkOf(storedSources('again.md'))).toHaveLength(1);
    ingest('Again', ['file:docs/a.md']);
    const sources = storedSources('again.md');
    expect(sources.filter(source => fileSourcePath(source) === 'docs/a.md')).toHaveLength(1);
    expect(checkOf(sources)).toEqual([]);
  });

  it('records each file source once, in order', () => {
    const recorded = recordFileSources(tempDir, ['file:docs/a.md', 'file:docs/b.md', 'file:./docs/a.md']);
    expect(recorded.sources.map(fileSourcePath)).toEqual(['docs/a.md', 'docs/b.md']);
    expect(recorded.unhashed).toEqual([]);
  });

  it('gives no lines for a withdrawn page', () => {
    ingest('Withdrawn', ['file:docs/a.md']);
    const page = readPage(tempDir, 'withdrawn.md')!;
    writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'changed\n');
    expect(pageStaleLines(page, staleSourceChecker(tempDir))).toHaveLength(1);
    const withdrawn = { ...page, frontmatter: { ...page.frontmatter, lifecycle: 'withdrawn' as const } };
    expect(pageStaleLines(withdrawn, staleSourceChecker(tempDir))).toEqual([]);
  });

  it('reads the lines of a page file only under <root>/.omc/wiki', async () => {
    ingest('Page file', ['file:docs/a.md']);
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'changed\n');
    expect(staleLinesForPageFile(path.join(tempDir, '.omc', 'wiki', 'page-file.md'))).toHaveLength(1);
    expect(staleLinesForPageFile(path.join(tempDir, 'docs', 'a.md'))).toEqual([]);
  });

  it('wiki_read, wiki_lookup and wiki_query add the check lines of a changed and a missing file', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tempDir });
    ingest('Two files', ['file:docs/a.md', 'file:docs/b.md']);
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'alpha changed\n');
    await fsp.rm(path.join(tempDir, 'docs', 'b.md'));
    const changed = '**Check:** docs/a.md changed since this note was written; check the note against it';
    const missing = '**Check:** docs/b.md is missing (moved, deleted or outside the project); check the note against it';

    // The wiki tools take the project from the process cwd, as the other wiki tool tests do.
    const previousCwd = process.cwd();
    process.chdir(tempDir);
    try {
      const read = JSON.stringify(await wikiReadTool.handler({ page: 'two-files', workingDirectory: tempDir }));
      expect(read).toContain(changed);
      expect(read).toContain(missing);

      const lookup = JSON.stringify(await wikiLookupTool.handler({ name: 'Two files', workingDirectory: tempDir }));
      expect(lookup).toContain(changed);
      expect(lookup).toContain(missing);

      const query = JSON.stringify(await wikiQueryTool.handler({ query: 'Two files', workingDirectory: tempDir }));
      expect(query).toContain(changed);
      expect(query).toContain(missing);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('adds no check line to a page without file sources', async () => {
    execFileSync('git', ['init', '-q'], { cwd: tempDir });
    ingest('Plain', ['session-1']);
    const previousCwd = process.cwd();
    process.chdir(tempDir);
    try {
      const read = JSON.stringify(await wikiReadTool.handler({ page: 'plain', workingDirectory: tempDir }));
      expect(read).not.toContain('**Check:**');
    } finally {
      process.chdir(previousCwd);
    }
  });
});
