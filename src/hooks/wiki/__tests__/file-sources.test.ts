/**
 * Tests for file sources of wiki pages: `file:<path>#sha256:<hex>` in sources, checked when a page is read.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fsp from 'fs/promises';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { ingestKnowledge } from '../ingest.js';
import { getWikiDir, readPage } from '../storage.js';
import {
  fileSourcePath,
  mergeStoredSources,
  pageStaleLines,
  recordFileSources,
  staleLinesForPageFile,
  staleSourceChecker,
} from '../wiki-evidence.js';
import { wikiIngestTool, wikiLookupTool, wikiQueryTool, wikiReadTool } from '../../../tools/wiki-tools.js';

const HASHED = /^file:docs\/a\.md#sha256:[0-9a-f]{64}$/;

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

  function ingest(title: string, sources?: string[], removeSources?: string[]) {
    return ingestKnowledge(tempDir, { title, content: `${title} body.`, tags: ['test'], category: 'reference', sources, removeSources });
  }

  function storedSources(slug: string): string[] {
    return readPage(tempDir, slug)!.frontmatter.sources;
  }

  function checkOf(sources: string[]): string[] {
    return staleSourceChecker(tempDir)(sources);
  }

  /** Runs a wiki tool with the project as process cwd, as the other wiki tool tests do. */
  async function inProject<T>(run: () => Promise<T>): Promise<T> {
    execFileSync('git', ['init', '-q'], { cwd: tempDir });
    const previousCwd = process.cwd();
    process.chdir(tempDir);
    try {
      return await run();
    } finally {
      process.chdir(previousCwd);
    }
  }

  it('stores one normalized entry per file, whatever form the path takes', () => {
    ingest('Forms', [
      'file:./docs/a.md',
      'file:docs\\a.md',
      'file:docs/a.md:1-2',
      'file:docs/a.md#L1',
      'file:  docs/a.md',
      `file:${path.join(tempDir, 'docs', 'a.md')}`,
      'file:',
    ]);
    const sources = storedSources('forms.md');
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatch(HASHED);
  });

  it('reads the file prefix without regard to case', () => {
    const recorded = recordFileSources(tempDir, ['File:docs/a.md']);
    expect(recorded.sources[0]).toMatch(HASHED);
  });

  it('stores a session id as it is and hashes the file sources only', () => {
    ingest('Mixed', ['file:docs/a.md', 'file:docs/missing.md', 'session-1']);
    const sources = storedSources('mixed.md');
    expect(sources[0]).toMatch(HASHED);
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

  it('gives a missing line for an outside file with a stored hash, without showing its content', () => {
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

  it('branch without the file, then back: the stored hash survives the absence and the file coming back is no change', async () => {
    ingest('Branch', ['file:docs/b.md']);
    const hashed = storedSources('branch.md');
    await fsp.rm(path.join(tempDir, 'docs', 'b.md'));

    const absent = ingest('Branch', ['file:docs/b.md']);
    expect(absent.unhashed).toEqual([]);
    expect(absent.removed).toEqual([]);
    expect(absent.missing).toEqual(['docs/b.md']);
    expect(storedSources('branch.md')).toEqual(hashed);
    expect(checkOf(storedSources('branch.md'))).toHaveLength(1);

    await fsp.writeFile(path.join(tempDir, 'docs', 'b.md'), 'gamma\n');
    expect(checkOf(storedSources('branch.md'))).toEqual([]);
  });

  it('a typo in a file source does not take the existing file source off the page', () => {
    ingest('Typo', ['file:docs/a.md']);
    const result = ingest('Typo', ['file:docs/typo.md']);
    const sources = storedSources('typo.md');
    expect(sources.map(fileSourcePath)).toEqual(['docs/a.md', 'docs/typo.md']);
    expect(sources[0]).toMatch(HASHED);
    expect(sources[1]).toBe('file:docs/typo.md');
    expect(result.unhashed).toEqual(['docs/typo.md']);
    expect(result.removed).toEqual([]);
  });

  it('a file that is gone stays on the page when a later ingest names other files', async () => {
    ingest('Gone', ['file:docs/a.md', 'file:docs/b.md']);
    await fsp.rm(path.join(tempDir, 'docs', 'b.md'));
    const result = ingest('Gone', ['file:docs/a.md']);
    expect(storedSources('gone.md').map(fileSourcePath)).toEqual(['docs/a.md', 'docs/b.md']);
    expect(result.missing).toEqual(['docs/b.md']);
  });

  it('removeSources takes a file source off the page, in any written form, and reports it', () => {
    ingest('Remove', ['file:docs/a.md', 'file:docs/b.md', 'session-1']);
    const result = ingest('Remove', [], ['file:./docs/b.md:1-2']);
    expect(storedSources('remove.md')).toEqual([storedSources('remove.md')[0], 'session-1']);
    expect(fileSourcePath(storedSources('remove.md')[0])).toBe('docs/a.md');
    expect(result.removed).toEqual(['docs/b.md']);
  });

  it('removeSources takes a source that is not a file off the page', () => {
    ingest('Session', ['session-1', 'session-2']);
    const result = ingest('Session', [], ['session-1']);
    expect(storedSources('session.md')).toEqual(['session-2']);
    expect(result.removed).toEqual(['session-1']);
  });

  it('removeSources lists nothing when the source is not on the page', () => {
    ingest('Nothing', ['file:docs/a.md']);
    const result = ingest('Nothing', [], ['file:docs/b.md']);
    expect(result.removed).toEqual([]);
    expect(storedSources('nothing.md')).toHaveLength(1);
  });

  it('keeps the existing entries of one file in their normalized form, one per file, and keeps the rest', () => {
    const merged = mergeStoredSources(
      tempDir,
      ['file:./docs/a.md:1-2', 'File:docs/a.md#L3', 'file:docs/a.md', 'file:docs', 'file:/etc/hosts', 'session-1'],
      [],
      [],
    );
    expect(merged.sources).toEqual(['file:docs/a.md', 'file:docs', 'file:/etc/hosts', 'session-1']);
    expect(merged.missing).toEqual(['docs', '/etc/hosts']);
  });

  it('keeps the hash of an existing file source over an entry without one', () => {
    const digest = createHash('sha256').update('alpha\nbeta\n').digest('hex');
    const merged = mergeStoredSources(tempDir, ['file:docs/a.md', `file:docs/a.md#sha256:${digest}`], [], []);
    expect(merged.sources).toEqual([`file:docs/a.md#sha256:${digest}`]);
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

  it('removes control characters from the path a line names', () => {
    const digest = createHash('sha256').update('x\n').digest('hex');
    const lines = checkOf([`file:docs/nl\u0001x.md#sha256:${digest}`]);
    expect(lines).toEqual(['docs/nlx.md is missing (moved, deleted or outside the project); check the note against it']);
  });

  it('gives a line per page when two pages name the same changed file', async () => {
    ingest('Twice one', ['file:docs/b.md']);
    ingest('Twice two', ['file:docs/b.md']);
    await fsp.writeFile(path.join(tempDir, 'docs', 'b.md'), 'changed b\n');
    const check = staleSourceChecker(tempDir);
    const lines = [...check(storedSources('twice-one.md')), ...check(storedSources('twice-two.md'))];
    expect(lines).toHaveLength(2);
  });

  it('reads the lines of a page file in the wiki directory of the root, and nothing else', async () => {
    ingest('Page file', ['file:docs/a.md']);
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'changed\n');
    const pageFile = path.join(getWikiDir(tempDir), 'page-file.md');
    expect(existsSync(pageFile)).toBe(true);
    expect(staleLinesForPageFile(tempDir, pageFile)).toHaveLength(1);
    expect(staleLinesForPageFile(tempDir, path.join(tempDir, 'docs', 'a.md'))).toEqual([]);
  });

  it('follows OMC_STATE_DIR: a page file under the state directory gets its lines', async () => {
    const stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wiki-state-dir-test-'));
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      execFileSync('git', ['init', '-q'], { cwd: tempDir });
      ingest('State', ['file:docs/a.md']);
      await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'changed\n');
      const pageFile = path.join(getWikiDir(tempDir), 'state.md');
      expect(pageFile.startsWith(stateDir)).toBe(true);
      expect(staleLinesForPageFile(tempDir, pageFile)).toHaveLength(1);
      expect(staleLinesForPageFile(tempDir, path.join(tempDir, '.omc', 'wiki', 'state.md'))).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
      await fsp.rm(stateDir, { recursive: true, force: true });
    }
  });

  it('wiki_read, wiki_lookup and wiki_query add the check lines of a changed and a missing file', async () => {
    ingest('Two files', ['file:docs/a.md', 'file:docs/b.md']);
    await fsp.writeFile(path.join(tempDir, 'docs', 'a.md'), 'alpha changed\n');
    await fsp.rm(path.join(tempDir, 'docs', 'b.md'));
    const changed = '**Check:** docs/a.md changed since this note was written; check the note against it';
    const missing = '**Check:** docs/b.md is missing (moved, deleted or outside the project); check the note against it';

    await inProject(async () => {
      const read = JSON.stringify(await wikiReadTool.handler({ page: 'two-files', workingDirectory: tempDir }));
      expect(read).toContain(changed);
      expect(read).toContain(missing);

      const lookup = JSON.stringify(await wikiLookupTool.handler({ name: 'Two files', workingDirectory: tempDir }));
      expect(lookup).toContain(changed);
      expect(lookup).toContain(missing);

      const query = JSON.stringify(await wikiQueryTool.handler({ query: 'Two files', workingDirectory: tempDir }));
      expect(query).toContain(changed);
      expect(query).toContain(missing);
    });
  });

  it('adds no check line to a page without file sources', async () => {
    ingest('Plain', ['session-1']);
    await inProject(async () => {
      const read = JSON.stringify(await wikiReadTool.handler({ page: 'plain', workingDirectory: tempDir }));
      expect(read).not.toContain('**Check:**');
    });
  });

  it('wiki_ingest says what it removed and which kept file sources are not found', async () => {
    ingest('Report', ['file:docs/a.md', 'file:docs/b.md']);
    await fsp.rm(path.join(tempDir, 'docs', 'a.md'));
    await inProject(async () => {
      const text = JSON.stringify(await wikiIngestTool.handler({
        title: 'Report',
        content: 'more text.',
        tags: ['test'],
        category: 'reference',
        removeSources: ['file:docs/b.md'],
        workingDirectory: tempDir,
      }));
      expect(text).toContain('Removed sources: docs/b.md');
      expect(text).toContain('Kept, file not found: docs/a.md');
    });
    expect(storedSources('report.md').map(fileSourcePath)).toEqual(['docs/a.md']);
  });
});
