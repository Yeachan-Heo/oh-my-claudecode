/**
 * Tests for wiki lifecycle operations (OMC_WIKI_HISTORY=1): correct, withdraw, supersede, merge, undo.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { runWikiLifecycle } from '../lifecycle.js';
import { queryWiki } from '../query.js';
import { listPages, readIndex, readPage, writePage } from '../storage.js';
import { sha256Hex } from '../history.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

const T0 = '2026-01-10T09:00:00.000Z';

describe('wiki lifecycle operations (OMC_WIKI_HISTORY=1)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-lifecycle-'));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousHistory = process.env.OMC_WIKI_HISTORY;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_HISTORY = '1';
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
    else process.env.OMC_WIKI_HISTORY = previousHistory;
  });

  const wikiPath = (filename: string) => path.join(tempDir, '.omc', 'wiki', filename);

  function seed(filename: string, title: string, content: string, extra: Record<string, unknown> = {}): void {
    writePage(tempDir, {
      filename,
      frontmatter: {
        title,
        tags: ['memory'],
        created: T0,
        updated: T0,
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        ...extra,
      },
      content: `\n# ${title}\n\n${content}\n`,
    });
  }

  it('corrects a page once per request id: a second call returns the same receipt and adds no page', () => {
    seed('auth.md', 'Auth', 'old text');
    const input = {
      action: 'correct' as const,
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-1',
      reason: 'fixed the flow',
    };

    const first = runWikiLifecycle(tempDir, input);
    const again = runWikiLifecycle(tempDir, input);

    expect(again).toEqual(first);
    expect(listPages(tempDir).sort()).toEqual(['auth-v2.md', 'auth.md']);
    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'auth-v2.md' });
    expect(readPage(tempDir, 'auth-v2.md')?.frontmatter.supersedes).toEqual(['auth.md']);
  });

  it('refuses an expected revision that is not the current one, and changes nothing', () => {
    seed('auth.md', 'Auth', 'old text');
    seed('auth.md', 'Auth', 'newer text');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-1',
      reason: 'stale view',
    })).toThrow(/revision_mismatch/);

    const page = readPage(tempDir, 'auth.md');
    expect(page?.frontmatter.revision).toBe(2);
    expect(page?.frontmatter.lifecycle).toBeUndefined();
  });

  it('keeps superseded and withdrawn pages out of query and index unless asked for', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-2',
      reason: 'fixed the flow',
    });

    expect(queryWiki(tempDir, 'text').map(match => match.page.filename)).toEqual(['auth-v2.md']);
    expect(queryWiki(tempDir, 'text', { includeInactive: true }).map(match => match.page.filename).sort())
      .toEqual(['auth-v2.md', 'auth.md']);
    expect(readIndex(tempDir)).not.toContain('(auth.md)');
    expect(readIndex(tempDir)).toContain('(auth-v2.md)');
  });

  it('withdraws a page without removing it and records the reason', () => {
    seed('auth.md', 'Auth', 'old text');

    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-2',
      reason: 'wrong source',
    });

    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({
      lifecycle: 'withdrawn',
      lifecycle_reason: 'wrong source',
    });
  });

  it('lets one page supersede up to 25 others and refuses more', () => {
    seed('current.md', 'Current', 'current text');
    seed('older.md', 'Older', 'older text');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'supersede',
      page: 'current.md',
      replaces: Array.from({ length: 26 }, (_, i) => `old-${i}.md`),
      expectedRevision: 1,
      requestId: 'req-supersede-big',
      reason: 'too many',
    })).toThrow(/at most 25/);

    runWikiLifecycle(tempDir, {
      action: 'supersede',
      page: 'current.md',
      replaces: ['older.md'],
      expectedRevision: 1,
      requestId: 'req-supersede-1',
      reason: 'replaced',
    });
    expect(readPage(tempDir, 'older.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'current.md' });
    expect(readPage(tempDir, 'current.md')?.frontmatter.supersedes).toEqual(['older.md']);
  });

  it('merges a duplicate into the surviving page and undo restores both pages byte for byte', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    seed('ana.md', 'Ana', 'Ana studies at [[Southeast University]].', {
      links: ['southeast-university.md'],
    });
    const seuBefore = sha256Hex(fs.readFileSync(wikiPath('seu.md')));
    const otherBefore = sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')));

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      expectedRevision: 1,
      requestId: 'req-merge-1',
      reason: 'same university',
    });

    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'archive', 'southeast-university.md'))).toBe(true);
    expect(readPage(tempDir, 'seu.md')?.frontmatter.merged_from).toEqual(['southeast-university.md']);
    expect(readPage(tempDir, 'ana.md')?.content).toContain('[[seu]]');
    expect(readPage(tempDir, 'ana.md')?.frontmatter.links).toEqual(['seu.md']);

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-1',
      requestId: 'req-undo-1',
      reason: 'merged by mistake',
    });

    expect(sha256Hex(fs.readFileSync(wikiPath('seu.md')))).toBe(seuBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')))).toBe(otherBefore);
    const archive = path.join(tempDir, '.omc', 'wiki', 'archive');
    expect(fs.existsSync(archive) ? fs.readdirSync(archive).filter(name => name.endsWith('.md')) : []).toEqual([]);
  });

  it('refuses an undo whose restored text is blacklisted before any page is restored', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      expectedRevision: 1,
      requestId: 'req-merge-blk',
      reason: 'same university',
    });
    fs.mkdirSync(path.join(tempDir, '.omc', 'memory'), { recursive: true });
    fs.writeFileSync(path.join(tempDir, '.omc', 'memory', 'blacklist.json'), JSON.stringify([{
      id: 'bl-undo0001', pattern: 'The same university', kind: 'substring', reason: 'test', createdAt: new Date().toISOString(),
    }]));
    const previous = process.env.OMC_MEMORY_GUARD;
    process.env.OMC_MEMORY_GUARD = '1';
    try {
      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-blk',
        requestId: 'req-undo-blk',
        reason: 'merged by mistake',
      })).toThrow(/BLACKLISTED:bl-undo0001/);
    } finally {
      if (previous === undefined) delete process.env.OMC_MEMORY_GUARD;
      else process.env.OMC_MEMORY_GUARD = previous;
    }
    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, '.omc', 'wiki', 'archive', 'southeast-university.md'))).toBe(true);
  });

  it('refuses to run with the switch off', () => {
    seed('auth.md', 'Auth', 'old text');
    delete process.env.OMC_WIKI_HISTORY;

    expect(() => runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-off',
      reason: 'switch off',
    })).toThrow(/OMC_WIKI_HISTORY=1/);
  });
});
