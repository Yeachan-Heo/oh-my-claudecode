/**
 * Tests for wiki lifecycle operations (OMC_WIKI_HISTORY=1): correct, withdraw, supersede, merge, undo.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp from 'fs/promises';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { liveRelations } from '../graph.js';
import { type PageState, runWikiLifecycle } from '../lifecycle.js';
import { listClaims, readClaim, runClaimWrite, writeClaimUnsafe } from '../claims.js';
import { attachEvidence } from '../wiki-evidence.js';
import { searchClaims } from '../claims-query.js';
import { queryWiki } from '../query.js';
import { deletePage, deletePageUnsafe, listPages, parseFrontmatter, readIndex, readPage, resolvePageReference, writePage, writePageUnsafe } from '../storage.js';
import { appendSnapshotUnsafe, readHistoryRows, readSnapshotBytes, sha256Hex } from '../history.js';
import { ingestKnowledge } from '../ingest.js';
import { listPageVersions, readPastPage } from '../past-time.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../types.js';

const T0 = '2026-01-10T09:00:00.000Z';

describe('wiki lifecycle operations (OMC_WIKI_HISTORY=1)', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(async () => {
    tempDir = fs.realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'wiki-lifecycle-')));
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
    expect(readPage(tempDir, 'auth-v2.md')?.frontmatter.lifecycle_at).toBeDefined();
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

  it('refuses a correct whose new title names a page file with a broken header, and changes neither file', () => {
    seed('auth.md', 'Auth', 'old text');
    fs.writeFileSync(wikiPath('auth-v2.md'), '# Auth v2\n\nno frontmatter here\n');
    const originalBefore = sha256Hex(fs.readFileSync(wikiPath('auth.md')));
    const brokenBefore = sha256Hex(fs.readFileSync(wikiPath('auth-v2.md')));

    expect(() => runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-broken-target',
      reason: 'fixed the flow',
    })).toThrow(/a page already exists but cannot be read: auth-v2\.md/);

    expect(sha256Hex(fs.readFileSync(wikiPath('auth.md')))).toBe(originalBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('auth-v2.md')))).toBe(brokenBefore);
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

  it('merges a duplicate into the surviving page and undo restores the content of both pages', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    seed('ana.md', 'Ana', 'Ana studies at [[Southeast University]].', {
      links: ['southeast-university.md'],
    });
    const seuBefore = readPage(tempDir, 'seu.md')?.content;
    const otherBefore = readPage(tempDir, 'southeast-university.md')?.content;
    const anaBefore = readPage(tempDir, 'ana.md')?.content;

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

    expect(readPage(tempDir, 'seu.md')?.content).toBe(seuBefore);
    expect(readPage(tempDir, 'seu.md')?.frontmatter.merged_from).toBeUndefined();
    expect(readPage(tempDir, 'southeast-university.md')?.content).toBe(otherBefore);
    expect(readPage(tempDir, 'ana.md')?.content).toBe(anaBefore);
    const archive = path.join(tempDir, '.omc', 'wiki', 'archive');
    expect(fs.existsSync(archive) ? fs.readdirSync(archive).filter(name => name.endsWith('.md')) : []).toEqual([]);
  });

  it('refuses an undo of a correction when the new page changed, and changes nothing before the refusal', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-undo',
      reason: 'fixed the flow',
    });
    seed('auth-v2.md', 'Auth v2', 'edited after the correction');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-correct-undo',
      requestId: 'req-undo-refused',
      reason: 'undo the correction',
    })).toThrow(/auth-v2\.md changed since req-correct-undo; undo refused/);

    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'auth-v2.md' });
    expect(readPage(tempDir, 'auth-v2.md')?.content).toContain('edited after the correction');
    const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-correct-undo.json'), 'utf-8'));
    expect(receipt.undoneBy).toBeUndefined();
  });

  it('undoes a correction after an edit of its replacement was undone, as the page holds what the correction left', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-chain',
      reason: 'fixed the flow',
    });
    runWikiLifecycle(tempDir, {
      action: 'edit', page: 'auth-v2.md', content: 'edited text', expectedRevision: 1, requestId: 'req-edit-replacement', reason: 'typo',
    });
    runWikiLifecycle(tempDir, {
      action: 'undo', target: 'req-edit-replacement', requestId: 'req-undo-edit', reason: 'wrong edit',
    });

    runWikiLifecycle(tempDir, {
      action: 'undo', target: 'req-correct-chain', requestId: 'req-undo-correct', reason: 'undo the correction',
    });

    expect(listPages(tempDir)).toEqual(['auth.md']);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).not.toBe('superseded');
    expect(readPage(tempDir, 'auth.md')?.frontmatter.superseded_by).toBeUndefined();
  });

  it('finishes an undo that an interruption stopped after it wrote the original back', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-undo-mid',
      reason: 'fixed the flow',
    });
    // The stopped undo wrote the original back as a new version and stopped before it removed the replacement.
    const stored = parseFrontmatter(readSnapshotBytes(path.join(tempDir, '.omc', 'wiki'), 'auth.md', 1)!.toString('utf-8'));
    writePageUnsafe(tempDir, { ...stored!, filename: 'auth.md' }, { op: 'undo', requestId: 'req-undo-mid' });

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-correct-undo-mid',
      requestId: 'req-undo-mid',
      reason: 'not needed',
    });

    expect(listPages(tempDir)).toEqual(['auth.md']);
    expect(readPage(tempDir, 'auth.md')?.content).toContain('old text');
    const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-correct-undo-mid.json'), 'utf-8'));
    expect(receipt.undoneBy).toBe('req-undo-mid');
  });

  it('finishes an undo that an interruption stopped after its last step, when the same request comes again', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-undo-end',
      reason: 'fixed the flow',
    });
    const undo = {
      action: 'undo' as const,
      target: 'req-correct-undo-end',
      requestId: 'req-undo-end',
      reason: 'not needed',
    };
    runWikiLifecycle(tempDir, undo);
    // The stopped undo had done every step and stopped before it wrote its receipt.
    fs.rmSync(wikiPath('.receipts/req-undo-end.json'));
    const target = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-correct-undo-end.json'), 'utf-8'));
    delete target.undoneBy;
    fs.writeFileSync(wikiPath('.receipts/req-correct-undo-end.json'), JSON.stringify(target, null, 2));

    runWikiLifecycle(tempDir, undo);

    expect(listPages(tempDir)).toEqual(['auth.md']);
    expect(readPage(tempDir, 'auth.md')?.content).toContain('old text');
    expect(JSON.parse(fs.readFileSync(wikiPath('.receipts/req-correct-undo-end.json'), 'utf-8')).undoneBy).toBe('req-undo-end');
  });

  it('returns the stored undo when a crash came after the target was marked undone and before the undo receipt', () => {
    const wiki = path.join(tempDir, '.omc', 'wiki');
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-between',
      reason: 'same university',
    });
    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-between',
      requestId: 'req-undo-between',
      reason: 'merged by mistake',
    });
    // The crash came between the target's undoneBy write and the undo's own receipt: only that receipt is gone.
    fs.unlinkSync(wikiPath('.receipts/req-undo-between.json'));
    const rowsBefore = readHistoryRows(wiki, 'southeast-university.md');

    const retried = runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-between',
      requestId: 'req-undo-between',
      reason: 'merged by mistake',
    });

    expect(retried.action).toBe('undo');
    expect(retried.target).toBe('req-merge-between');
    // The steps ran once: no new history row, and the page is back with its text.
    expect(readHistoryRows(wiki, 'southeast-university.md')).toEqual(rowsBefore);
    expect(readPage(tempDir, 'southeast-university.md')?.content).toContain('The same university.');
    const undoReceipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-undo-between.json'), 'utf-8'));
    expect(undoReceipt.requestId).toBe('req-undo-between');
    const target = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-merge-between.json'), 'utf-8'));
    expect(target.undoneBy).toBe('req-undo-between');
  });

  it('finishes a supersede that an interruption stopped after it wrote the replaced page, with the same request id', () => {
    seed('older.md', 'Older', 'old text');
    seed('current.md', 'Current', 'new text');
    // The interrupted run superseded the older page for this request, and stopped before it wrote the current page.
    const older = readPage(tempDir, 'older.md')!;
    writePageUnsafe(tempDir, {
      ...older,
      frontmatter: { ...older.frontmatter, lifecycle: 'superseded', superseded_by: 'current.md', lifecycle_at: T0, lifecycle_reason: 'replaced' },
    }, { op: 'supersede', requestId: 'req-supersede-resume', at: T0 });

    const receipt = runWikiLifecycle(tempDir, {
      action: 'supersede', page: 'current.md', replaces: ['older.md'], expectedRevision: 1, at: T0, requestId: 'req-supersede-resume', reason: 'replaced',
    });

    expect(receipt.effects.map(effect => effect.filename).sort()).toEqual(['current.md', 'older.md']);
    expect(readPage(tempDir, 'current.md')?.frontmatter.supersedes).toEqual(['older.md']);
    expect(readPage(tempDir, 'older.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'current.md' });
    expect(fs.existsSync(wikiPath('.receipts/req-supersede-resume.json'))).toBe(true);
    // The receipt makes the replacement undoable.
    runWikiLifecycle(tempDir, { action: 'undo', target: 'req-supersede-resume', requestId: 'req-undo-supersede-resume', reason: 'not needed' });
    expect(readPage(tempDir, 'older.md')?.frontmatter.lifecycle).toBeUndefined();
    expect(readPage(tempDir, 'current.md')?.frontmatter.supersedes).toBeUndefined();
  });

  it('finishes a supersede that an interruption stopped after it wrote the replaced page and the survivor, with the same request id', () => {
    seed('older.md', 'Older', 'old text');
    seed('current.md', 'Current', 'current text');
    // The interrupted run wrote both pages for this request, and stopped before its receipt.
    const older = readPage(tempDir, 'older.md')!;
    writePageUnsafe(tempDir, {
      ...older,
      frontmatter: { ...older.frontmatter, lifecycle: 'superseded', superseded_by: 'current.md', lifecycle_at: T0, lifecycle_reason: 'replaced' },
    }, { op: 'supersede', requestId: 'req-supersede-both', at: T0 });
    const current = readPage(tempDir, 'current.md')!;
    writePageUnsafe(tempDir, {
      ...current,
      frontmatter: { ...current.frontmatter, supersedes: ['older.md'], lifecycle_at: T0 },
    }, { op: 'supersede', requestId: 'req-supersede-both', at: T0 });

    const receipt = runWikiLifecycle(tempDir, {
      action: 'supersede', page: 'current.md', replaces: ['older.md'], expectedRevision: 1, at: T0, requestId: 'req-supersede-both', reason: 'replaced',
    });

    expect(receipt.effects.map(effect => effect.filename)).toEqual(['older.md', 'current.md']);
    expect(readPage(tempDir, 'current.md')?.frontmatter.revision).toBe(2);
    expect(readPage(tempDir, 'older.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'current.md' });
    expect(fs.existsSync(wikiPath('.receipts/req-supersede-both.json'))).toBe(true);
  });

  it('finishes a withdraw that an interruption stopped after it wrote the page, with its receipt, and the undo brings the page back', () => {
    seed('auth.md', 'Auth', 'old text');
    const page = readPage(tempDir, 'auth.md')!;
    // The interrupted run withdrew the page for this request, and stopped before its receipt.
    writePageUnsafe(tempDir, {
      ...page,
      frontmatter: { ...page.frontmatter, lifecycle: 'withdrawn', lifecycle_at: T0, lifecycle_reason: 'gone' },
    }, { op: 'withdraw', requestId: 'req-withdraw-resume', at: T0 });

    runWikiLifecycle(tempDir, { action: 'withdraw', page: 'auth.md', expectedRevision: 1, requestId: 'req-withdraw-resume', reason: 'gone' });

    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBe('withdrawn');
    expect(fs.existsSync(wikiPath('.receipts/req-withdraw-resume.json'))).toBe(true);
    runWikiLifecycle(tempDir, { action: 'undo', target: 'req-withdraw-resume', requestId: 'req-undo-withdraw-resume', reason: 'back' });
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();
  });

  // The replacement of an interrupted correct, written as the interrupted run left it.
  function leftReplacement(extra: Record<string, unknown> = {}, content = 'new text'): void {
    writePage(tempDir, {
      filename: 'auth-v2.md',
      frontmatter: {
        title: 'Auth v2',
        tags: ['memory'],
        created: T0,
        updated: T0,
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        supersedes: ['auth.md'],
        ...extra,
      },
      content: `\n# Auth v2\n\n${content}\n`,
    });
  }

  const resumeInput = {
    action: 'correct' as const,
    page: 'auth.md',
    title: 'Auth v2',
    content: 'new text',
    expectedRevision: 1,
    requestId: 'req-correct-guard',
    reason: 'fixed the flow',
  };

  it('does not finish an interrupted correct when the original was revised after the interruption', () => {
    seed('auth.md', 'Auth', 'old text');
    leftReplacement();
    const page = readPage(tempDir, 'auth.md')!;
    writePage(tempDir, { ...page, content: '\n# Auth\n\nedited after the interruption\n' });

    expect(() => runWikiLifecycle(tempDir, resumeInput)).toThrow(/revision_mismatch/);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();
  });

  it('does not finish an interrupted correct when its replacement was withdrawn after the interruption', () => {
    seed('auth.md', 'Auth', 'old text');
    leftReplacement({ lifecycle: 'withdrawn' });

    expect(() => runWikiLifecycle(tempDir, resumeInput)).toThrow(/auth-v2\.md is withdrawn, not active/);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();
  });

  it('does not finish an interrupted correct for a request with other tags', () => {
    seed('auth.md', 'Auth', 'old text');
    leftReplacement();

    expect(() => runWikiLifecycle(tempDir, { ...resumeInput, tags: ['other'] })).toThrow(/a page already exists: auth-v2\.md/);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();
  });

  it('refuses a correct onto another page of the replacement title that supersedes the original with other content', () => {
    seed('auth.md', 'Auth', 'old text');
    leftReplacement({}, 'other text');

    expect(() => runWikiLifecycle(tempDir, resumeInput)).toThrow(/a page already exists: auth-v2\.md/);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();
  });

  it('refuses a correct onto another page of the replacement title with the same content and no supersedes', () => {
    seed('auth.md', 'Auth', 'old text');
    writePage(tempDir, {
      filename: 'auth-v2.md',
      frontmatter: {
        title: 'Auth v2',
        tags: ['memory'],
        created: T0,
        updated: T0,
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# Auth v2\n\nnew text\n',
    });

    expect(() => runWikiLifecycle(tempDir, resumeInput)).toThrow(/a page already exists: auth-v2\.md/);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();
  });

  it('refuses a second request with the title and content of a finished correct as superseded, not active', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, { ...resumeInput, requestId: 'req-correct-first' });

    expect(() => runWikiLifecycle(tempDir, { ...resumeInput, requestId: 'req-correct-second' })).toThrow(/auth\.md is superseded, not active/);
    expect(listPages(tempDir).sort()).toEqual(['auth-v2.md', 'auth.md']);
  });

  it('carries to the replacement the relations whose quote the new content still holds', () => {
    seed('billing.md', 'Billing', 'Billing text.');
    seed('auth.md', 'Auth', 'Billing is kept. Login is old.', {
      relations: [
        { rel: 'USES', to: 'billing.md', source: 'notes.md', evidence: 'Billing is kept.' },
        { rel: 'USES', to: 'billing.md', source: 'notes.md', evidence: 'Login is old.' },
      ],
    });

    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'Billing is kept.',
      expectedRevision: 1,
      requestId: 'req-correct-relations',
      reason: 'login removed',
    });

    expect(readPage(tempDir, 'auth-v2.md')?.frontmatter.relations).toEqual([
      { rel: 'USES', to: 'billing.md', source: 'notes.md', evidence: 'Billing is kept.' },
    ]);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.relations).toHaveLength(2);
  });

  it('finishes a correct that an interruption stopped after it wrote the replacement, when the request comes again', () => {
    seed('auth.md', 'Auth', 'old text');
    const input = {
      action: 'correct' as const,
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-resume-1',
      reason: 'fixed the flow',
    };
    // The interrupted run wrote the replacement and stopped before it superseded the page.
    writePage(tempDir, {
      filename: 'auth-v2.md',
      frontmatter: {
        title: 'Auth v2',
        tags: ['memory'],
        created: T0,
        updated: T0,
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        supersedes: ['auth.md'],
      },
      content: '\n# Auth v2\n\nnew text\n',
    });

    const receipt = runWikiLifecycle(tempDir, input);

    expect(listPages(tempDir).sort()).toEqual(['auth-v2.md', 'auth.md']);
    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'auth-v2.md' });
    expect(receipt.effects.map(effect => effect.kind)).toEqual(['create', 'write']);
    expect(runWikiLifecycle(tempDir, input)).toEqual(receipt);
  });

  it('finishes a correct with sources that an interruption stopped before its receipt, and keeps the note source the page holds', () => {
    const note = `claude-note:notes/auth.md#sha256:${'c'.repeat(64)}`;
    seed('auth.md', 'Auth', 'old text', { sources: [note] });
    const input = { ...resumeInput, requestId: 'req-correct-sources-cut', sources: ['session-2'] };
    // The interrupted run wrote the replacement with the sources it was given and the note, then stopped before its receipt.
    leftReplacement({ sources: ['session-2', note] });

    const receipt = runWikiLifecycle(tempDir, input);

    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'auth-v2.md' });
    expect(readPage(tempDir, 'auth-v2.md')?.frontmatter.sources).toEqual(['session-2', note]);
    expect(runWikiLifecycle(tempDir, input)).toEqual(receipt);
  });

  it('refuses a repeat of an interrupted correct with other aliases, and finishes it with the aliases it was first given', () => {
    seed('auth.md', 'Auth', 'old text');
    const input = { ...resumeInput, requestId: 'req-correct-aliases-cut', aliases: ['Login'] };
    leftReplacement({ aliases: ['Login'] });

    expect(() => runWikiLifecycle(tempDir, { ...input, aliases: ['Sign in'] })).toThrow(/a page already exists: auth-v2\.md/);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();

    runWikiLifecycle(tempDir, input);
    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'auth-v2.md' });
    expect(readPage(tempDir, 'auth-v2.md')?.frontmatter.aliases).toEqual(['Login']);
  });

  it('finishes an interrupted correct whose content has CRLF line endings, as text pasted from Windows has', () => {
    seed('auth.md', 'Auth', 'old text');
    // The interrupted run wrote the replacement with CRLF line endings and stopped before it superseded the page.
    leftReplacement({}, 'line one\r\nline two');

    const receipt = runWikiLifecycle(tempDir, { ...resumeInput, requestId: 'req-correct-crlf', content: 'line one\r\nline two' });

    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'auth-v2.md' });
    expect(receipt.effects.map(effect => effect.kind)).toEqual(['create', 'write']);
  });

  it('finishes a correct that an interruption stopped before its receipt, and undo of it restores the page', () => {
    seed('auth.md', 'Auth', 'old text');
    const input = {
      action: 'correct' as const,
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-resume-2',
      reason: 'fixed the flow',
    };
    runWikiLifecycle(tempDir, input);
    // The receipt is the last thing a correct writes: without it the same request has to finish the operation.
    fs.rmSync(wikiPath('.receipts/req-correct-resume-2.json'));

    const receipt = runWikiLifecycle(tempDir, input);

    expect(listPages(tempDir).sort()).toEqual(['auth-v2.md', 'auth.md']);
    expect(receipt.effects.map(effect => effect.kind)).toEqual(['create', 'write']);
    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-correct-resume-2',
      requestId: 'req-undo-resume-2',
      reason: 'not needed',
    });
    expect(listPages(tempDir)).toEqual(['auth.md']);
    expect(readPage(tempDir, 'auth.md')?.content).toContain('old text');
  });

  it('refuses a merge whose archive target is taken, before any page changes', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    seed('ana.md', 'Ana', 'Ana studies at [[Southeast University]].', { links: ['southeast-university.md'] });
    fs.mkdirSync(wikiPath('archive'), { recursive: true });
    fs.writeFileSync(wikiPath('archive/southeast-university.md'), 'an older archived page');
    const seuBefore = sha256Hex(fs.readFileSync(wikiPath('seu.md')));
    const anaBefore = sha256Hex(fs.readFileSync(wikiPath('ana.md')));

    expect(() => runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-occupied',
      reason: 'same university',
    })).toThrow(/archive already holds southeast-university\.md/);

    expect(sha256Hex(fs.readFileSync(wikiPath('seu.md')))).toBe(seuBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('ana.md')))).toBe(anaBefore);
    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(true);
  });

  it('refuses an undo target that is not a request id, before it reads any file', () => {
    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: '../../outside',
      requestId: 'req-undo-bad-target',
      reason: 'bad target',
    })).toThrow(/target: use 1 to 128/);
  });

  it('undo of a withdrawal restores the page content as a new version', () => {
    seed('auth.md', 'Auth', 'old text');
    const before = readPage(tempDir, 'auth.md')?.content;
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-undo',
      reason: 'wrong source',
    });

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-withdraw-undo',
      requestId: 'req-undo-withdraw',
      reason: 'withdrawn by mistake',
    });

    expect(readPage(tempDir, 'auth.md')?.content).toBe(before);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();
    expect(readPage(tempDir, 'auth.md')?.frontmatter.revision).toBe(3);
  });

  it('undo of a correction restores the original page and removes the replacement', () => {
    seed('auth.md', 'Auth', 'old text');
    const before = readPage(tempDir, 'auth.md')?.content;
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-undo-ok',
      reason: 'fixed the flow',
    });

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-correct-undo-ok',
      requestId: 'req-undo-correct-ok',
      reason: 'not needed',
    });

    expect(readPage(tempDir, 'auth.md')?.content).toBe(before);
    expect(listPages(tempDir)).toEqual(['auth.md']);
  });

  it('accepts a supersede of exactly 25 pages', () => {
    seed('current.md', 'Current', 'current text');
    const replaces = Array.from({ length: 25 }, (_, i) => {
      seed(`old-${i}.md`, `Old ${i}`, 'old text');
      return `old-${i}.md`;
    });

    runWikiLifecycle(tempDir, {
      action: 'supersede',
      page: 'current.md',
      replaces,
      expectedRevision: 1,
      requestId: 'req-supersede-25',
      reason: 'exactly the limit',
    });

    expect(readPage(tempDir, 'current.md')?.frontmatter.supersedes).toHaveLength(25);
  });

  it('refuses an undo of a merge when the survivor changed, and leaves the archived page archived', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-edited',
      reason: 'same university',
    });
    seed('seu.md', 'seu', 'edited after the merge');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-edited',
      requestId: 'req-undo-edited',
      reason: 'undo the merge',
    })).toThrow(/seu\.md changed since req-merge-edited; undo refused/);

    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(false);
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(true);
    const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-merge-edited.json'), 'utf-8'));
    expect(receipt.undoneBy).toBeUndefined();
  });

  it('continues the version numbers of a name reused after its page was archived', () => {
    seed('b.md', 'B', 'first');
    seed('b.md', 'B', 'second');
    seed('b.md', 'B', 'third');
    fs.mkdirSync(wikiPath('archive'), { recursive: true });
    fs.renameSync(wikiPath('b.md'), wikiPath('archive/b.md'));
    seed('b.md', 'B', 'reborn');
    seed('b.md', 'B', 'reborn again');

    expect(readHistoryRows(path.join(tempDir, '.omc', 'wiki'), 'b.md').map(row => row.revision)).toEqual([1, 2, 3]);
  });

  it('keeps a lifecycle line it cannot read as a raw line on the next write', () => {
    seed('draft.md', 'Draft', 'body', { lifecycle: 'draft' });
    expect(fs.readFileSync(wikiPath('draft.md'), 'utf-8')).toContain('lifecycle: draft');

    writePage(tempDir, readPage(tempDir, 'draft.md')!);

    expect(fs.readFileSync(wikiPath('draft.md'), 'utf-8')).toContain('lifecycle: draft');
  });

  it('does not serve a page that a hand-written lifecycle line marks withdrawn, while the switch is off', () => {
    seed('auth.md', 'Auth', 'old text', { lifecycle: 'withdrawn' });
    delete process.env.OMC_WIKI_HISTORY;

    expect(queryWiki(tempDir, 'text').map(match => match.page.filename)).toEqual([]);
  });

  it('refuses ingest into a page that is not active, and changes nothing', () => {
    seed('auth.md', 'Auth', 'old text', { lifecycle: 'withdrawn' });
    const before = sha256Hex(fs.readFileSync(wikiPath('auth.md')));

    expect(() => ingestKnowledge(tempDir, {
      title: 'Auth',
      content: 'new knowledge',
      tags: ['memory'],
      category: 'reference',
    })).toThrow(/not active/);

    expect(sha256Hex(fs.readFileSync(wikiPath('auth.md')))).toBe(before);
  });

  it('keeps the version that was current when merge archived a page, in its history', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'first text');
    seed('southeast-university.md', 'Southeast University', 'second text');

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-history',
      reason: 'same university',
    });
    expect(listPageVersions(tempDir, 'southeast-university.md').map(version => version.revision)).toEqual([1, 2]);

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-history',
      requestId: 'req-undo-history',
      reason: 'merged by mistake',
    });
    // The undo writes the archived bytes back as a new version; the archive row stays in the history, unmarked.
    expect(listPageVersions(tempDir, 'southeast-university.md').map(version => version.revision)).toEqual([1, 2, 3]);
    const rows = readHistoryRows(path.join(tempDir, '.omc', 'wiki'), 'southeast-university.md');
    expect(rows.map(row => row.revision)).toEqual([1, 2]);
    expect(rows[1].op).toBe('merge');
    expect(rows[1].archived).toBeUndefined();
    expect(readPage(tempDir, 'southeast-university.md')?.content).toContain('second text');
  });

  it('refuses to undo a merge onto another page of that name that has the same content and other tags', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-foreign',
      reason: 'same university',
    });
    seed('southeast-university.md', 'Southeast University', 'The same university.', { tags: ['other'] });

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-foreign',
      requestId: 'req-undo-foreign',
      reason: 'merged by mistake',
    })).toThrow(/a page named southeast-university\.md exists; undo refused/);
    expect(readPage(tempDir, 'southeast-university.md')?.frontmatter.tags).toEqual(['other']);
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(true);
  });

  it('deletes a page that an undo of its merge put back, with its whole history', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'first text');
    seed('southeast-university.md', 'Southeast University', 'second text');
    const wiki = path.join(tempDir, '.omc', 'wiki');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-delete-undo',
      reason: 'same university',
    });
    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-delete-undo',
      requestId: 'req-undo-delete-undo',
      reason: 'merged by mistake',
    });

    expect(deletePageUnsafe(tempDir, 'southeast-university.md')).toBe(true);

    expect(readHistoryRows(wiki, 'southeast-university.md')).toEqual([]);
  });

  it('deletes a page that was merged again after an undo, with its whole history', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'first text');
    const wiki = path.join(tempDir, '.omc', 'wiki');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-first',
      reason: 'same university',
    });
    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-first',
      requestId: 'req-undo-first',
      reason: 'merged by mistake',
    });
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-again',
      reason: 'same university',
    });
    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-again',
      requestId: 'req-undo-again',
      reason: 'merged by mistake again',
    });

    expect(deletePageUnsafe(tempDir, 'southeast-university.md')).toBe(true);

    expect(readHistoryRows(wiki, 'southeast-university.md')).toEqual([]);
  });

  it('undoes a merge that an earlier undo stopped after it wrote the page back', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-stopped',
      reason: 'same university',
    });
    // The stopped undo had written the page back and had not yet removed the archive file.
    fs.copyFileSync(wikiPath('archive/southeast-university.md'), wikiPath('southeast-university.md'));

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-stopped',
      requestId: 'req-undo-stopped',
      reason: 'merged by mistake',
    });

    expect(readPage(tempDir, 'southeast-university.md')?.content).toContain('The same university.');
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(false);
    const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-merge-stopped.json'), 'utf-8'));
    expect(receipt.undoneBy).toBe('req-undo-stopped');
  });

  it('undoes a merge that an earlier undo stopped after it removed the archive file', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-removed',
      reason: 'same university',
    });
    // The stopped undo had written the page back and removed the archive file, and stopped before the next step.
    fs.copyFileSync(wikiPath('archive/southeast-university.md'), wikiPath('southeast-university.md'));
    fs.unlinkSync(wikiPath('archive/southeast-university.md'));

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-removed',
      requestId: 'req-undo-removed',
      reason: 'merged by mistake',
    });

    expect(readPage(tempDir, 'southeast-university.md')?.content).toContain('The same university.');
    const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-merge-removed.json'), 'utf-8'));
    expect(receipt.undoneBy).toBe('req-undo-removed');
  });

  it('refuses an undo of a merge when another page took the name after an earlier undo stopped', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-taken',
      reason: 'same university',
    });
    seed('southeast-university.md', 'Southeast University', 'a different page');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-taken',
      requestId: 'req-undo-taken',
      reason: 'merged by mistake',
    })).toThrow(/a page named southeast-university\.md exists; undo refused/);

    expect(readPage(tempDir, 'southeast-university.md')?.content).toContain('a different page');
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(true);
  });

  it('refuses a merge of a page whose relations line it cannot read, and changes neither file', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.', {
      relations: [{ rel: 'OWNS', to: 'billing.md', source: 'notes.md', evidence: 'Alice owns billing' }],
    });
    const text = fs.readFileSync(wikiPath('seu.md'), 'utf-8');
    fs.writeFileSync(wikiPath('seu.md'), text.replace('\n---\n', '\nrelations: [not json\n---\n'));
    const survivorBefore = sha256Hex(fs.readFileSync(wikiPath('seu.md')));
    const otherBefore = sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')));

    expect(() => runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-raw-relations',
      reason: 'same university',
    })).toThrow(/seu\.md: relations line in page is not valid JSON; fix it by hand; merge refused/);

    expect(sha256Hex(fs.readFileSync(wikiPath('seu.md')))).toBe(survivorBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')))).toBe(otherBefore);
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(false);
  });

  /** Replaces the line of `key` in a page with `raw`, or adds `raw` to its frontmatter when the page has no such line. */
  function setKeyLines(filename: string, key: string, raw: string): void {
    const file = wikiPath(filename);
    const text = fs.readFileSync(file, 'utf-8');
    const line = new RegExp(`^${key}: .*$`, 'm');
    fs.writeFileSync(file, line.test(text) ? text.replace(line, raw) : text.replace('\n---\n', `\n${raw}\n---\n`));
  }

  /** Puts a raw block under `key` in a page: a mapping where a list is expected, which this version cannot read. */
  function setUnreadableList(filename: string, key: string): void {
    setKeyLines(filename, key, `${key}:\n  key: value`);
  }

  it.each([
    ['aliases', 'seu.md'],
    ['aliases', 'southeast-university.md'],
    ['links', 'seu.md'],
    ['merged_from', 'seu.md'],
  ])('refuses a merge of a page whose %s line it cannot read (%s), and changes neither file', (key, unreadablePage) => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    setUnreadableList(unreadablePage, key);
    const survivorBefore = sha256Hex(fs.readFileSync(wikiPath('seu.md')));
    const otherBefore = sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')));

    expect(() => runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: `req-merge-raw-${key}-${unreadablePage}`,
      reason: 'same university',
    })).toThrow(`${unreadablePage}: ${key} line in page is not a list this version reads; write it as ${key}: ["..."] or delete the line; merge refused`);

    expect(sha256Hex(fs.readFileSync(wikiPath('seu.md')))).toBe(survivorBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')))).toBe(otherBefore);
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(false);
  });

  it('refuses a merge of a merged page whose relations line it cannot read, and changes neither file', () => {
    // Guard: the merged page is refused on a relations line before the change too.
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.', {
      relations: [{ rel: 'OWNS', to: 'billing.md', source: 'notes.md', evidence: 'Alice owns billing' }],
    });
    setKeyLines('southeast-university.md', 'relations', 'relations: [not json');
    const survivorBefore = sha256Hex(fs.readFileSync(wikiPath('seu.md')));
    const otherBefore = sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')));

    expect(() => runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-raw-relations-other',
      reason: 'same university',
    })).toThrow(/southeast-university\.md: relations line in page is not valid JSON; fix it by hand; merge refused/);

    expect(sha256Hex(fs.readFileSync(wikiPath('seu.md')))).toBe(survivorBefore);
    expect(sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')))).toBe(otherBefore);
    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(false);
  });

  it.each(['links', 'merged_from'])('merges when the merged page holds a raw %s line, and archives the page unchanged', key => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    setUnreadableList('southeast-university.md', key);
    const otherBefore = sha256Hex(fs.readFileSync(wikiPath('southeast-university.md')));

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: `req-merge-other-raw-${key}`,
      reason: 'same university',
    });

    expect(sha256Hex(fs.readFileSync(wikiPath('archive/southeast-university.md')))).toBe(otherBefore);
    expect(readPage(tempDir, 'seu.md')?.frontmatter.merged_from).toEqual(['southeast-university.md']);
  });

  it.each([
    ['aliases', 'seu.md'],
    ['aliases', 'southeast-university.md'],
    ['links', 'seu.md'],
    ['links', 'southeast-university.md'],
    ['merged_from', 'seu.md'],
    ['merged_from', 'southeast-university.md'],
  ])('merges when the %s key of %s has no value, as an empty list', (key, emptyPage) => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    setKeyLines(emptyPage, key, `${key}:`);

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: `req-merge-empty-${key}-${emptyPage}`,
      reason: 'same university',
    });

    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(true);
    expect(readPage(tempDir, 'seu.md')?.frontmatter.merged_from).toEqual(['southeast-university.md']);
  });

  it('merges pages saved with CRLF line endings and one-line lists', () => {
    // Guard: readable before the change too; it pins that CRLF and one-line lists are not refused.
    seed('seu.md', 'seu', 'SEU is a university.', { aliases: ['SEU'] });
    seed('southeast-university.md', 'Southeast University', 'The same university.', {
      aliases: ['Southeast'],
      merged_from: ['old.md'],
    });
    for (const filename of ['seu.md', 'southeast-university.md']) {
      fs.writeFileSync(wikiPath(filename), fs.readFileSync(wikiPath(filename), 'utf-8').replace(/\n/g, '\r\n'));
    }

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-crlf-one-line',
      reason: 'same university',
    });

    expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(true);
    expect(readPage(tempDir, 'seu.md')?.frontmatter.aliases).toEqual(expect.arrayContaining(['SEU', 'Southeast']));
    expect(readPage(tempDir, 'seu.md')?.frontmatter.merged_from).toEqual(['southeast-university.md']);
  });

  it('keeps an unreadable links line of a page that the merge redirects to the survivor', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    seed('ana.md', 'Ana', 'Ana studies at [[Southeast University]].');
    setUnreadableList('ana.md', 'links');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-redirect-raw-links',
      reason: 'same university',
    });

    const ana = fs.readFileSync(wikiPath('ana.md'), 'utf-8');
    expect(ana).toContain('Ana studies at [[seu]].');
    expect(ana).toContain('\nlinks:\n  key: value\n');
  });

  it('undo of a merge keeps the unreadable links line of a third page', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    seed('ana.md', 'Ana', 'Ana studies at [[Southeast University]].');
    setUnreadableList('ana.md', 'links');
    const anaBefore = readPage(tempDir, 'ana.md')?.content;
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-third-links',
      reason: 'same university',
    });

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-third-links',
      requestId: 'req-undo-third-links',
      reason: 'merged by mistake',
    });

    expect(readPage(tempDir, 'ana.md')?.content).toBe(anaBefore);
    expect(fs.readFileSync(wikiPath('ana.md'), 'utf-8')).toContain('\nlinks:\n  key: value\n');
  });

  it('keeps a dead quote of the merged page out of the survivor and out of the graph', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('billing.md', 'Billing', 'Billing is run by the finance team.');
    seed('southeast-university.md', 'Southeast University', 'The same university.', {
      relations: [{ rel: 'OWNS', to: 'billing.md', source: 'notes.md', evidence: 'Alice owns billing' }],
    });
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-dead-quote',
      reason: 'same university',
    });

    expect(readPage(tempDir, 'seu.md')?.content).not.toContain('Alice owns billing');
    expect(liveRelations(tempDir).map(edge => edge.evidence)).not.toContain('Alice owns billing');
  });

  it('points the links of a quote the survivor takes at the survivor, and records the pages it links', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('billing.md', 'Billing', 'Billing is run by the finance team.');
    const quote = '[[Billing]] belongs to [[Southeast University]].';
    seed('southeast-university.md', 'Southeast University', quote, {
      relations: [{ rel: 'OWNS', to: 'billing.md', source: 'notes.md', evidence: quote }],
    });
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-quote-links',
      reason: 'same university',
    });

    const survivor = readPage(tempDir, 'seu.md');
    expect(survivor?.content).toContain('[[Billing]] belongs to [[seu]].');
    expect(survivor?.content).not.toContain('[[Southeast University]]');
    expect(survivor?.frontmatter.links).toContain('billing.md');
    expect(survivor?.frontmatter.links).not.toContain('seu.md');
  });

  it('includes a withdrawn page in a query at a world time when inactive pages are asked for', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-asof',
      reason: 'wrong source',
    });

    expect(queryWiki(tempDir, 'text', { includeInactive: true, asOf: new Date().toISOString() }).map(match => match.page.filename))
      .toEqual(['auth.md']);
  });

  it('keeps the versions an archived page left under its name when a correction takes the name, and undo keeps them', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'first text');
    seed('southeast-university.md', 'Southeast University', 'second text');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-name',
      reason: 'same university',
    });
    const wiki = path.join(tempDir, '.omc', 'wiki');
    expect(readHistoryRows(wiki, 'southeast-university.md').map(row => row.revision)).toEqual([1, 2]);

    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'seu.md',
      title: 'Southeast University',
      content: 'new text',
      expectedRevision: 2,
      requestId: 'req-correct-name',
      reason: 'new name',
    });
    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-correct-name',
      requestId: 'req-undo-name',
      reason: 'not needed',
    });

    expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(false);
    expect(readHistoryRows(wiki, 'southeast-university.md').map(row => row.revision)).toEqual([1, 2, 3]);
    expect(fs.existsSync(path.join(wiki, 'archive', 'southeast-university.md'))).toBe(true);
  });

  it('deletes a merge survivor with its whole history and keeps the versions of the page the merge archived', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'first text');
    seed('southeast-university.md', 'Southeast University', 'second text');
    const wiki = path.join(tempDir, '.omc', 'wiki');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-survivor',
      reason: 'same university',
    });
    expect(readHistoryRows(wiki, 'seu.md').length).toBeGreaterThan(0);

    expect(deletePageUnsafe(tempDir, 'seu.md')).toBe(true);

    expect(readHistoryRows(wiki, 'seu.md')).toEqual([]);
    expect(readHistoryRows(wiki, 'southeast-university.md').map(row => row.revision)).toEqual([1, 2]);
  });

  it('deletes the page that holds a name and keeps the versions an archived page left under it', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'first text');
    seed('southeast-university.md', 'Southeast University', 'second text');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-delete',
      reason: 'same university',
    });
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'seu.md',
      title: 'Southeast University',
      content: 'new text',
      expectedRevision: 2,
      requestId: 'req-correct-delete',
      reason: 'new name',
    });

    expect(deletePageUnsafe(tempDir, 'southeast-university.md')).toBe(true);
    expect(readHistoryRows(path.join(tempDir, '.omc', 'wiki'), 'southeast-university.md').map(row => row.revision)).toEqual([1, 2]);
  });

  it('points relations and superseded_by at the survivor on merge, carries aliases and relations, and undo reverts them', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.', {
      aliases: ['SEU'],
      relations: [{ rel: 'LOCATED_IN', to: 'city.md', source: 'notes.md', evidence: 'in the city' }],
    });
    seed('city.md', 'City', 'A city.');
    seed('ana.md', 'Ana', 'Ana studies in the city.', {
      relations: [{ rel: 'STUDIES_AT', to: 'southeast-university.md', source: 'notes.md', evidence: 'Ana studies there' }],
    });
    seed('old.md', 'Old', 'An old note.', { lifecycle: 'superseded', superseded_by: 'southeast-university.md' });

    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-graph',
      reason: 'same university',
    });

    expect(readPage(tempDir, 'ana.md')?.frontmatter.relations).toEqual([
      { rel: 'STUDIES_AT', to: 'seu.md', source: 'notes.md', evidence: 'Ana studies there' },
    ]);
    expect(readPage(tempDir, 'old.md')?.frontmatter.superseded_by).toBe('seu.md');
    expect(readPage(tempDir, 'seu.md')?.frontmatter.aliases).toEqual(['Southeast University', 'SEU']);
    expect(readPage(tempDir, 'seu.md')?.frontmatter.relations).toEqual([
      { rel: 'LOCATED_IN', to: 'city.md', source: 'notes.md', evidence: 'in the city' },
    ]);

    runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-merge-graph',
      requestId: 'req-undo-graph',
      reason: 'merged by mistake',
    });

    expect(readPage(tempDir, 'ana.md')?.frontmatter.relations?.[0].to).toBe('southeast-university.md');
    expect(readPage(tempDir, 'old.md')?.frontmatter.superseded_by).toBe('southeast-university.md');
    expect(readPage(tempDir, 'seu.md')?.frontmatter.aliases).toBeUndefined();
    expect(readPage(tempDir, 'seu.md')?.frontmatter.relations).toBeUndefined();
  });

  it('keeps a merge in the history after its undo, so a read between the merge and the undo finds no version', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));
      seed('seu.md', 'seu', 'SEU is a university.');
      seed('southeast-university.md', 'Southeast University', 'The same university.');
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'seu.md',
        other: 'southeast-university.md',
        requestId: 'req-merge-time',
        reason: 'same university',
      });
      vi.setSystemTime(new Date('2026-02-20T00:00:00.000Z'));
      runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-time',
        requestId: 'req-undo-time',
        reason: 'merged by mistake',
      });

      expect(listPageVersions(tempDir, 'southeast-university.md').map(version => version.op)).toContain('merge');
      expect(readPastPage(tempDir, 'southeast-university.md', { knownAsOf: '2026-02-10T00:00:00.000Z' })?.verdict).not.toBe('value');
      expect(readPastPage(tempDir, 'southeast-university.md', { knownAsOf: '2026-01-20T00:00:00.000Z' })?.verdict).toBe('value');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a page that an undone correct created, so a read between the correct and its undo still finds it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));
      seed('auth.md', 'Auth', 'old text');
      runWikiLifecycle(tempDir, {
        action: 'correct',
        page: 'auth.md',
        title: 'Auth v2',
        content: 'new text',
        expectedRevision: 1,
        requestId: 'req-correct-time',
        reason: 'new scope',
      });
      vi.setSystemTime(new Date('2026-02-20T00:00:00.000Z'));
      runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-correct-time',
        requestId: 'req-undo-correct-time',
        reason: 'not needed',
      });

      const read = readPastPage(tempDir, 'auth-v2.md', { knownAsOf: '2026-02-10T00:00:00.000Z' });
      expect(read?.verdict).toBe('value');
      expect(read?.page?.content).toContain('new text');
    } finally {
      vi.useRealTimers();
    }
  });

  it('records the version of a page without an updated line from its creation, not from the time it was read', () => {
    const created = '2026-02-01T09:00:00.000Z';
    fs.mkdirSync(path.join(tempDir, '.omc', 'wiki'), { recursive: true });
    fs.writeFileSync(wikiPath('note.md'), [
      '---',
      'title: "Note"',
      'tags: []',
      `created: ${created}`,
      'sources: []',
      'links: []',
      'category: reference',
      'confidence: medium',
      `schemaVersion: ${WIKI_SCHEMA_VERSION}`,
      '---',
      '',
      '# Note',
      '',
      'first text',
      '',
    ].join('\n'));
    writePage(tempDir, { ...readPage(tempDir, 'note.md')!, content: '\n# Note\n\nsecond text\n' });

    expect(listPageVersions(tempDir, 'note.md')[0].recordedAt).toBe(created);
  });

  it('records the first stored version of an existing page no earlier than its last update', () => {
    const updated = '2026-02-01T09:00:00.000Z';
    seed('auth.md', 'Auth', 'old text', { updated });
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-time',
      reason: 'wrong source',
    });

    expect(readHistoryRows(path.join(tempDir, '.omc', 'wiki'), 'auth.md')[0].recordedAt).toBe(updated);
  });

  it('resolves the file name of an archived page only in historical reads', () => {
    seed('seu.md', 'seu', 'SEU is a university.');
    seed('southeast-university.md', 'Southeast University', 'The same university.');
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'seu.md',
      other: 'southeast-university.md',
      requestId: 'req-merge-ref',
      reason: 'same university',
    });

    expect(resolvePageReference(tempDir, 'southeast-university.md', true)).toBe('southeast-university.md');
    expect(resolvePageReference(tempDir, 'southeast-university.md')).not.toBe('southeast-university.md');
  });

  it('keeps the items of a block list under supersedes through the next write', () => {
    seed('auth.md', 'Auth', 'old text');
    const text = fs.readFileSync(wikiPath('auth.md'), 'utf-8');
    fs.writeFileSync(wikiPath('auth.md'), text.replace('\n---\n', '\nsupersedes:\n  - old-adr\n---\n'));

    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-block',
      reason: 'wrong source',
    });

    expect(fs.readFileSync(wikiPath('auth.md'), 'utf-8')).toContain('supersedes: ["old-adr"]');
  });

  it('refuses a request id used before for a different request, and changes nothing', () => {
    seed('auth.md', 'Auth', 'old text');
    const request = { action: 'withdraw' as const, page: 'auth.md', expectedRevision: 1, requestId: 'req-same-id', reason: 'first reason' };
    runWikiLifecycle(tempDir, request);
    const after = fs.readFileSync(wikiPath('auth.md'), 'utf-8');

    expect(() => runWikiLifecycle(tempDir, { ...request, reason: 'second reason' })).toThrow(/already used for a different request/);
    expect(fs.readFileSync(wikiPath('auth.md'), 'utf-8')).toBe(after);
  });

  it('refuses a second undo of the same operation', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-twice',
      reason: 'wrong source',
    });
    runWikiLifecycle(tempDir, { action: 'undo', target: 'req-withdraw-twice', requestId: 'req-undo-first', reason: 'mistake' });

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-withdraw-twice',
      requestId: 'req-undo-second',
      reason: 'mistake',
    })).toThrow(/already undone by req-undo-first/);
  });

  it('refuses an undo of an undo', () => {
    seed('auth.md', 'Auth', 'old text');
    runWikiLifecycle(tempDir, {
      action: 'withdraw',
      page: 'auth.md',
      expectedRevision: 1,
      requestId: 'req-withdraw-undo-of-undo',
      reason: 'wrong source',
    });
    runWikiLifecycle(tempDir, { action: 'undo', target: 'req-withdraw-undo-of-undo', requestId: 'req-undo-first-chain', reason: 'mistake' });

    expect(() => runWikiLifecycle(tempDir, {
      action: 'undo',
      target: 'req-undo-first-chain',
      requestId: 'req-undo-of-undo',
      reason: 'mistake',
    })).toThrow('an undo cannot be undone');
  });

  it('undo of a supersede restores the replaced pages and the survivor', () => {
    seed('current.md', 'Current', 'current text');
    seed('older.md', 'Older', 'older text');
    runWikiLifecycle(tempDir, {
      action: 'supersede',
      page: 'current.md',
      replaces: ['older.md'],
      expectedRevision: 1,
      requestId: 'req-supersede-undo',
      reason: 'newer source',
    });

    runWikiLifecycle(tempDir, { action: 'undo', target: 'req-supersede-undo', requestId: 'req-undo-supersede', reason: 'not needed' });

    expect(readPage(tempDir, 'older.md')?.frontmatter.lifecycle).toBeUndefined();
    expect(readPage(tempDir, 'older.md')?.frontmatter.superseded_by).toBeUndefined();
    expect(readPage(tempDir, 'current.md')?.frontmatter.supersedes).toBeUndefined();
  });

  it('gives each page whose state changes a later lifecycle_at, also in one millisecond and after the clock went back', () => {
    seed('current.md', 'Current', 'current text');
    seed('older.md', 'Older', 'older text');
    const stamps = () => ['current.md', 'older.md'].map(name => readPage(tempDir, name)?.frontmatter.lifecycle_at);
    const supersede = (requestId: string, expectedRevision: number) => runWikiLifecycle(tempDir, {
      action: 'supersede', page: 'current.md', replaces: ['older.md'], expectedRevision, requestId, reason: 'newer source',
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));
      supersede('req-stamp-1', 1);
      expect(stamps()).toEqual(['2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z']);

      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-stamp-1', requestId: 'req-stamp-undo', reason: 'not needed' });
      expect(stamps()).toEqual(['2026-02-01T00:00:00.001Z', '2026-02-01T00:00:00.001Z']);

      vi.setSystemTime(new Date('2026-01-31T00:00:00.000Z'));
      supersede('req-stamp-2', 3);
      expect(stamps()).toEqual(['2026-02-01T00:00:00.002Z', '2026-02-01T00:00:00.002Z']);
    } finally {
      vi.useRealTimers();
    }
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

  it('correct with decidedAt ends the old page on that day and starts the new one on it', () => {
    seed('auth.md', 'Auth', 'old text', { valid_from: '2026-01-01' });

    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      decidedAt: '2026-06-01',
      expectedRevision: 1,
      requestId: 'req-correct-decided',
      reason: 'changed',
    });

    expect(readPage(tempDir, 'auth.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', valid_until: '2026-06-01' });
    const next = readPage(tempDir, 'auth-v2.md')?.frontmatter;
    expect(next?.valid_from).toBe('2026-06-01');
    expect(next?.valid_until).toBeUndefined();
  });

  it('correct keeps origin, evidence and about of the page unless the request sets them', () => {
    seed('auth.md', 'Auth', 'old text', { origin: 'owner', evidence: 'ticket 9', about: ['auth.ts'] });
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-carry',
      reason: 'fixed the flow',
    });
    expect(readPage(tempDir, 'auth-v2.md')?.frontmatter).toMatchObject({ origin: 'owner', evidence: 'ticket 9', about: ['auth.ts'] });

    seed('billing.md', 'Billing', 'old text', { origin: 'owner', evidence: 'ticket 9', about: ['billing.ts'] });
    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'billing.md',
      title: 'Billing v2',
      content: 'new text',
      origin: 'agent',
      evidence: null,
      about: null,
      expectedRevision: 1,
      requestId: 'req-correct-override',
      reason: 'agent rewrote it',
    });
    const rewritten = readPage(tempDir, 'billing-v2.md')?.frontmatter;
    expect(rewritten?.origin).toBe('agent');
    expect(rewritten?.evidence).toBeUndefined();
    expect(rewritten?.about).toBeUndefined();
  });

  it('correct keeps a scalar about as the raw line it was written as', () => {
    seed('auth.md', 'Auth', 'old text');
    const text = fs.readFileSync(wikiPath('auth.md'), 'utf-8');
    fs.writeFileSync(wikiPath('auth.md'), text.replace('\n---\n', '\nabout: tekst\n---\n'));

    runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      requestId: 'req-correct-scalar-about',
      reason: 'fixed the flow',
    });

    expect(fs.readFileSync(wikiPath('auth-v2.md'), 'utf-8')).toContain('\nabout: tekst\n');
    expect(readPage(tempDir, 'auth-v2.md')?.frontmatter.extra).toContain('about: tekst');
  });

  it('correct refuses a decision day before the page holds from, a later day and an impossible day, and changes nothing', () => {
    seed('auth.md', 'Auth', 'old text', { valid_from: '2026-03-01' });
    const input = { action: 'correct' as const, page: 'auth.md', title: 'Auth v2', content: 'new text', expectedRevision: 1, reason: 'fixed the flow' };

    expect(() => runWikiLifecycle(tempDir, { ...input, decidedAt: '2026-02-28', requestId: 'req-day-before' }))
      .toThrow('the decision day 2026-02-28 is before auth.md holds from 2026-03-01');
    expect(() => runWikiLifecycle(tempDir, { ...input, decidedAt: '2999-01-01', requestId: 'req-day-future' })).toThrow('after today');
    expect(() => runWikiLifecycle(tempDir, { ...input, decidedAt: '2026-02-30', requestId: 'req-day-calendar' })).toThrow('calendar');

    expect(listPages(tempDir).sort()).toEqual(['auth.md']);
    expect(readPage(tempDir, 'auth.md')?.frontmatter.lifecycle).toBeUndefined();
  });

  it('correct refuses a page changed by hand since the request read it, and overwrites nothing', () => {
    seed('auth.md', 'Auth', 'old text');
    const read = sha256Hex(fs.readFileSync(wikiPath('auth.md')));
    fs.appendFileSync(wikiPath('auth.md'), '\nAdded by hand.\n');

    expect(() => runWikiLifecycle(tempDir, {
      action: 'correct',
      page: 'auth.md',
      title: 'Auth v2',
      content: 'new text',
      expectedRevision: 1,
      expectedSha256: read,
      requestId: 'req-correct-hand',
      reason: 'fixed the flow',
    })).toThrow(/hash_mismatch/);

    expect(listPages(tempDir).sort()).toEqual(['auth.md']);
    expect(fs.readFileSync(wikiPath('auth.md'), 'utf-8')).toContain('Added by hand.');
  });

  it('supersede with decidedAt ends the replaced pages on that day and starts the survivor on it', () => {
    seed('current.md', 'Current', 'current text');
    seed('older.md', 'Older', 'older text', { valid_from: '2026-01-01' });

    runWikiLifecycle(tempDir, {
      action: 'supersede',
      page: 'current.md',
      replaces: ['older.md'],
      decidedAt: '2026-05-01',
      expectedRevision: 1,
      requestId: 'req-supersede-decided',
      reason: 'newer source',
    });

    expect(readPage(tempDir, 'older.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', valid_until: '2026-05-01' });
    expect(readPage(tempDir, 'current.md')?.frontmatter.valid_from).toBe('2026-05-01');
  });

  describe('claims of a merged page', () => {
    it('keeps find-person on a claim about a merged person, and undo gives the claim back its page', () => {
      const previousClaims = process.env.OMC_WIKI_CLAIMS;
      process.env.OMC_WIKI_CLAIMS = '1';
      try {
        const person = (filename: string) => writePage(tempDir, {
          filename,
          frontmatter: {
            title: filename,
            tags: ['person'],
            created: T0,
            updated: T0,
            sources: [],
            links: [],
            category: 'reference',
            confidence: 'medium',
            schemaVersion: WIKI_SCHEMA_VERSION,
          },
          content: `\n# ${filename}\n\nbody\n`,
        });
        person('alice.md');
        person('alice-dup.md');
        fs.mkdirSync(path.join(tempDir, 'docs'));
        fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), ['one', 'two', 'three', 'four', 'five'].join('\n') + '\n');
        const evidence = attachEvidence(tempDir, {
          kind: 'file',
          path: 'docs/a.md',
          lines: { from: 3, to: 5 },
          quote: 'three',
          privacyTier: 'internal',
        }).id;
        runClaimWrite(tempDir, {
          action: 'add',
          requestId: 'req-claim-alice',
          subject: 'alice-dup.md',
          text: 'Alice moved to Berlin.',
          claimKind: 'fact',
          assertionOrigin: 'source',
          evidence: [evidence],
          attribution: 'Alice',
        });
        const personSubjects = () => searchClaims(tempDir, 'Alice', 'find-person').claims.map(hit => hit.subject);
        expect(personSubjects()).toEqual(['alice-dup.md']);

        runWikiLifecycle(tempDir, {
          action: 'merge',
          page: 'alice.md',
          other: 'alice-dup.md',
          requestId: 'req-merge-person',
          reason: 'same person',
        });
        expect(personSubjects()).toEqual(['alice.md']);

        runWikiLifecycle(tempDir, {
          action: 'undo',
          target: 'req-merge-person',
          requestId: 'req-undo-person',
          reason: 'merged by mistake',
        });
        expect(personSubjects()).toEqual(['alice-dup.md']);
      } finally {
        if (previousClaims === undefined) delete process.env.OMC_WIKI_CLAIMS;
        else process.env.OMC_WIKI_CLAIMS = previousClaims;
      }
    });

    /** Runs with the claims switch on, as the find-person test does. */
    function withClaims(run: () => void): void {
      const previous = process.env.OMC_WIKI_CLAIMS;
      process.env.OMC_WIKI_CLAIMS = '1';
      try {
        run();
      } finally {
        if (previous === undefined) delete process.env.OMC_WIKI_CLAIMS;
        else process.env.OMC_WIKI_CLAIMS = previous;
      }
    }

    const idOfText = (text: string): string => listClaims(tempDir).find(claim => claim.text === text)?.frontmatter.id ?? '';

    /** Two pages about one university, a relation claim with the merged page as to, and one with it as subject. */
    function seedMergeRelations(): { toId: string; fromId: string } {
      seed('seu.md', 'seu', 'SEU is a university.');
      seed('southeast-university.md', 'Southeast University', 'The same university.');
      seed('ana.md', 'Ana', 'Ana studies at Southeast University.');
      fs.mkdirSync(path.join(tempDir, 'docs'));
      fs.writeFileSync(path.join(tempDir, 'docs', 'a.md'), 'one\ntwo\nthree\n');
      const evidence = attachEvidence(tempDir, {
        kind: 'file',
        path: 'docs/a.md',
        lines: { from: 1, to: 3 },
        quote: 'one',
        privacyTier: 'internal',
      }).id;
      runClaimWrite(tempDir, {
        action: 'add',
        requestId: 'req-claim-to',
        subject: 'ana.md',
        text: 'Ana studies at Southeast University.',
        claimKind: 'relation',
        assertionOrigin: 'source',
        evidence: [evidence],
        to: 'southeast-university.md',
        relationType: 'STUDIES_AT',
      });
      runClaimWrite(tempDir, {
        action: 'add',
        requestId: 'req-claim-from',
        subject: 'southeast-university.md',
        text: 'Southeast University is in Poznan.',
        claimKind: 'relation',
        assertionOrigin: 'source',
        evidence: [evidence],
        to: 'ana.md',
        relationType: 'LOCATED_IN',
      });
      return {
        toId: idOfText('Ana studies at Southeast University.'),
        fromId: idOfText('Southeast University is in Poznan.'),
      };
    }

    it('merge moves the relation claims that name the merged page as from or to, and undo gives them back after a withdrawal', () => withClaims(() => {
      const { toId, fromId } = seedMergeRelations();
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'seu.md',
        other: 'southeast-university.md',
        requestId: 'req-merge-links',
        reason: 'same university',
      });
      expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ subject: 'ana.md', to: 'seu.md' });
      expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'seu.md', from: 'seu.md', to: 'ana.md' });

      runClaimWrite(tempDir, { action: 'withdraw', requestId: 'req-withdraw-to', id: toId, expectedRevision: 1, reason: 'no longer true' });
      runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-links',
        requestId: 'req-undo-links',
        reason: 'merged by mistake',
      });

      expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ lifecycle: 'withdrawn', subject: 'ana.md', to: 'southeast-university.md' });
      expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'southeast-university.md', from: 'southeast-university.md', to: 'ana.md' });
    }));

    it('undo of a merge after a correction gives back the moved claim and the claim that replaced it', () => withClaims(() => {
      const { toId } = seedMergeRelations();
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'seu.md',
        other: 'southeast-university.md',
        requestId: 'req-merge-corrected',
        reason: 'same university',
      });
      runClaimWrite(tempDir, {
        action: 'correct',
        requestId: 'req-correct-moved',
        id: toId,
        text: 'Ana studies at Southeast University in Poznan.',
        expectedRevision: 1,
        reason: 'more precise',
      });
      const replacementId = idOfText('Ana studies at Southeast University in Poznan.');
      expect(readClaim(tempDir, replacementId)?.frontmatter).toMatchObject({ lifecycle: 'active', subject: 'ana.md', to: 'seu.md', supersedes: [toId] });

      runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-corrected',
        requestId: 'req-undo-corrected',
        reason: 'merged by mistake',
      });

      expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ lifecycle: 'superseded', subject: 'ana.md', to: 'southeast-university.md' });
      expect(readClaim(tempDir, replacementId)?.frontmatter).toMatchObject({ lifecycle: 'active', subject: 'ana.md', to: 'southeast-university.md' });
    }));

    it('undo of a merge keeps the link of a replacement made before the merge', () => withClaims(() => {
      const { toId } = seedMergeRelations();
      runClaimWrite(tempDir, {
        action: 'correct',
        requestId: 'req-correct-before-merge',
        id: toId,
        text: 'Ana studies at Southeast University in Poznan.',
        to: 'seu.md',
        expectedRevision: 1,
        reason: 'the survivor is the right page',
      });
      const replacementId = idOfText('Ana studies at Southeast University in Poznan.');
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'seu.md',
        other: 'southeast-university.md',
        requestId: 'req-merge-after-correct',
        reason: 'same university',
      });
      runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-after-correct',
        requestId: 'req-undo-after-correct',
        reason: 'merged by mistake',
      });

      expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ lifecycle: 'superseded', subject: 'ana.md', to: 'southeast-university.md' });
      expect(readClaim(tempDir, replacementId)?.frontmatter).toMatchObject({ lifecycle: 'active', subject: 'ana.md', to: 'seu.md' });
    }));

    it('refuses an undo of a merge when a moved link was changed to another page, and changes nothing', () => withClaims(() => {
      const { toId, fromId } = seedMergeRelations();
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'seu.md',
        other: 'southeast-university.md',
        requestId: 'req-merge-relinked',
        reason: 'same university',
      });
      const moved = readClaim(tempDir, toId);
      if (moved === null) throw new Error('the moved claim is missing');
      writeClaimUnsafe(tempDir, { frontmatter: { ...moved.frontmatter, to: 'ana.md' }, text: moved.text });

      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-relinked',
        requestId: 'req-undo-relinked',
        reason: 'undo the merge',
      })).toThrow(/to of claim .* changed since req-merge-relinked; undo refused/);
      expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ subject: 'ana.md', to: 'ana.md' });
      expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'seu.md', from: 'seu.md' });
      expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(true);
    }));


    it('finishes an undo of a merge that an interruption stopped after it gave a moved claim back', () => withClaims(() => {
      const { toId, fromId } = seedMergeRelations();
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'seu.md',
        other: 'southeast-university.md',
        requestId: 'req-merge-claims-undo',
        reason: 'same university',
      });
      // The stopped undo wrote the claim back to the merged page, and stopped before it restored the archived page.
      const moved = readClaim(tempDir, toId);
      if (moved === null) throw new Error('the moved claim is missing');
      writeClaimUnsafe(tempDir, { frontmatter: { ...moved.frontmatter, to: 'southeast-university.md' }, text: moved.text });

      runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-claims-undo',
        requestId: 'req-undo-claims',
        reason: 'merged by mistake',
      });

      expect(fs.existsSync(wikiPath('southeast-university.md'))).toBe(true);
      expect(fs.existsSync(wikiPath('archive/southeast-university.md'))).toBe(false);
      expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ subject: 'ana.md', to: 'southeast-university.md' });
      expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'southeast-university.md', from: 'southeast-university.md', to: 'ana.md' });
      expect(JSON.parse(fs.readFileSync(wikiPath('.receipts/req-merge-claims-undo.json'), 'utf-8')).undoneBy).toBe('req-undo-claims');
    }));

    it('finishes an undo of a merge that an earlier undo stopped after it restored a claim', () => withClaims(() => {
      const { toId, fromId } = seedMergeRelations();
      const toBefore = readClaim(tempDir, toId)!;
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'seu.md',
        other: 'southeast-university.md',
        requestId: 'req-merge-claim-stopped',
        reason: 'same university',
      });
      // The stopped undo had written one claim back and had not reached the other claim or the pages.
      writeClaimUnsafe(tempDir, toBefore);

      runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-merge-claim-stopped',
        requestId: 'req-undo-claim-stopped',
        reason: 'merged by mistake',
      });

      expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ subject: 'ana.md', to: 'southeast-university.md' });
      expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'southeast-university.md', from: 'southeast-university.md', to: 'ana.md' });
      const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-merge-claim-stopped.json'), 'utf-8'));
      expect(receipt.undoneBy).toBe('req-undo-claim-stopped');
    }));

    it('gives no graph edge for a relation claim whose from or to page is withdrawn', () => withClaims(() => {
      seedMergeRelations();
      // One claim names the page as to, the other as from.
      expect(liveRelations(tempDir).map(edge => `${edge.from}>${edge.to}`).sort())
        .toEqual(['ana.md>southeast-university.md', 'southeast-university.md>ana.md']);

      runWikiLifecycle(tempDir, {
        action: 'withdraw',
        page: 'southeast-university.md',
        expectedRevision: 1,
        requestId: 'req-withdraw-page',
        reason: 'wrong page',
      });

      expect(liveRelations(tempDir)).toEqual([]);
    }));

    it('returns the stored undo of a merge with claims when a crash came after undoneBy was written', () => withClaims(() => {
      const { toId, fromId } = seedMergeRelations();
      runWikiLifecycle(tempDir, {
        action: 'merge',
        page: 'seu.md',
        other: 'southeast-university.md',
        requestId: 'req-merge-claim-between',
        reason: 'same university',
      });
      const request = {
        action: 'undo' as const,
        target: 'req-merge-claim-between',
        requestId: 'req-undo-claim-between',
        reason: 'merged by mistake',
      };
      runWikiLifecycle(tempDir, request);
      // The crash came between the target's undoneBy write and the undo's own receipt: only that receipt is gone.
      fs.unlinkSync(wikiPath('.receipts/req-undo-claim-between.json'));

      expect(runWikiLifecycle(tempDir, request)).toMatchObject({ action: 'undo', target: 'req-merge-claim-between' });

      expect(readClaim(tempDir, toId)?.frontmatter).toMatchObject({ subject: 'ana.md', to: 'southeast-university.md' });
      expect(readClaim(tempDir, fromId)?.frontmatter).toMatchObject({ subject: 'southeast-university.md', from: 'southeast-university.md', to: 'ana.md' });
      const receipt = JSON.parse(fs.readFileSync(wikiPath('.receipts/req-merge-claim-between.json'), 'utf-8'));
      expect(receipt.undoneBy).toBe('req-undo-claim-between');
    }));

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
  });

  describe('edit', () => {
    it('keeps the file name and the title, and stores the replaced text as a version', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');

      const receipt = runWikiLifecycle(tempDir, {
        action: 'edit',
        page: 'decision.md',
        content: 'Use 60 seconds.',
        expectedRevision: 1,
        requestId: 'req-edit-1',
        reason: 'typo in the TTL',
      });

      expect(listPages(tempDir)).toEqual(['decision.md']);
      const page = readPage(tempDir, 'decision.md');
      expect(page?.frontmatter).toMatchObject({ title: 'Cache TTL', revision: 2 });
      expect(page?.frontmatter.lifecycle).toBeUndefined();
      expect(page?.content).toContain('Use 60 seconds.');
      expect(page?.content).not.toContain('Use 30 seconds.');
      expect(receipt.effects).toEqual([
        expect.objectContaining({ kind: 'write', filename: 'decision.md', revisionBefore: 1, revisionAfter: 2 }),
      ]);
      expect(readSnapshotBytes(path.join(tempDir, '.omc', 'wiki'), 'decision.md', 1)?.toString('utf-8')).toContain('Use 30 seconds.');
    });

    it('refuses an expected revision that is not the current one, and keeps the file', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      seed('decision.md', 'Cache TTL', 'Use 45 seconds.');
      const before = sha256Hex(fs.readFileSync(wikiPath('decision.md')));

      expect(() => runWikiLifecycle(tempDir, {
        action: 'edit',
        page: 'decision.md',
        content: 'Use 60 seconds.',
        expectedRevision: 1,
        requestId: 'req-edit-stale',
        reason: 'typo in the TTL',
      })).toThrow(/revision_mismatch/);

      expect(sha256Hex(fs.readFileSync(wikiPath('decision.md')))).toBe(before);
      expect(readPage(tempDir, 'decision.md')?.frontmatter.revision).toBe(2);
    });

    it('undo writes back the text the edit replaced, under the same title', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit',
        page: 'decision.md',
        content: 'Use 60 seconds.',
        expectedRevision: 1,
        requestId: 'req-edit-undo',
        reason: 'typo in the TTL',
      });

      const receipt = runWikiLifecycle(tempDir, {
        action: 'undo',
        target: 'req-edit-undo',
        requestId: 'req-undo-edit',
        reason: 'wrong edit',
      });

      expect(receipt.action).toBe('undo');
      const page = readPage(tempDir, 'decision.md');
      expect(page?.content).toContain('Use 30 seconds.');
      expect(page?.content).not.toContain('Use 60 seconds.');
      expect(page?.frontmatter.title).toBe('Cache TTL');
      expect(listPages(tempDir)).toEqual(['decision.md']);
    });

    it('a second undo takes back the edit before the first, when the page holds what the second undo left', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 45 seconds.', expectedRevision: 1, requestId: 'req-edit-first', reason: 'first',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 2, requestId: 'req-edit-second', reason: 'second',
      });
      runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-second', requestId: 'req-undo-second', reason: 'wrong second edit',
      });
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Use 45 seconds.');

      const receipt = runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-first', requestId: 'req-undo-first', reason: 'wrong first edit',
      });

      expect(receipt.action).toBe('undo');
      const page = readPage(tempDir, 'decision.md');
      expect(page?.content).toContain('Use 30 seconds.');
      expect(page?.content).not.toContain('Use 45 seconds.');
      expect(page?.frontmatter.title).toBe('Cache TTL');
      expect(listPages(tempDir)).toEqual(['decision.md']);
    });

    it('refuses a second undo after a hand edit between the undos, and changes nothing', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 45 seconds.', expectedRevision: 1, requestId: 'req-edit-first', reason: 'first',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 2, requestId: 'req-edit-second', reason: 'second',
      });
      runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-second', requestId: 'req-undo-second', reason: 'wrong second edit',
      });
      fs.appendFileSync(wikiPath('decision.md'), '\nAdded by hand.\n');
      const before = sha256Hex(fs.readFileSync(wikiPath('decision.md')));

      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-first', requestId: 'req-undo-first', reason: 'wrong first edit',
      })).toThrow(/decision\.md changed since req-edit-first; undo refused/);

      expect(sha256Hex(fs.readFileSync(wikiPath('decision.md')))).toBe(before);
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Added by hand.');
    });

    it.each<[string, (page: WikiPage) => WikiPage]>([
      ['the title', page => ({ ...page, frontmatter: { ...page.frontmatter, title: 'Cache TTL v2' } })],
      ['the tags', page => ({ ...page, frontmatter: { ...page.frontmatter, tags: ['other'] } })],
      ['recall', page => ({ ...page, frontmatter: { ...page.frontmatter, recall: true } })],
      ['recall_summary', page => ({ ...page, frontmatter: { ...page.frontmatter, recall_summary: 'Use 30 seconds.' } })],
      ['lifecycle', page => ({ ...page, frontmatter: { ...page.frontmatter, lifecycle: 'withdrawn' } })],
      ['the text', page => ({ ...page, content: '\n# Cache TTL\n\nUse 50 seconds.\n' })],
    ])('refuses a second undo after a change to %s made between the undos, and changes nothing', (_label, change) => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 45 seconds.', expectedRevision: 1, requestId: 'req-edit-first', reason: 'first',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 2, requestId: 'req-edit-second', reason: 'second',
      });
      runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-second', requestId: 'req-undo-second', reason: 'wrong second edit',
      });
      writePage(tempDir, change(readPage(tempDir, 'decision.md')!));
      const before = sha256Hex(fs.readFileSync(wikiPath('decision.md')));

      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-first', requestId: 'req-undo-first', reason: 'wrong first edit',
      })).toThrow(/decision\.md changed since req-edit-first; undo refused/);

      expect(sha256Hex(fs.readFileSync(wikiPath('decision.md')))).toBe(before);
    });

    it('refuses to undo the first edit when a later edit went back to the same text, and changes nothing', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 45 seconds.', expectedRevision: 1, requestId: 'req-edit-x', reason: 'first',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 2, requestId: 'req-edit-y', reason: 'second',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 45 seconds.', expectedRevision: 3, requestId: 'req-edit-back', reason: 'back to the first',
      });
      const before = sha256Hex(fs.readFileSync(wikiPath('decision.md')));

      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-x', requestId: 'req-undo-x', reason: 'undo first',
      })).toThrow(/decision\.md changed since req-edit-x; undo refused/);

      expect(sha256Hex(fs.readFileSync(wikiPath('decision.md')))).toBe(before);
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Use 45 seconds.');
      expect(JSON.parse(fs.readFileSync(wikiPath('.receipts/req-edit-x.json'), 'utf-8')).undoneBy).toBeUndefined();
    });

    it('refuses to undo an edit when another write stored the text the edit left again, and changes nothing', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 45 seconds.', expectedRevision: 1, requestId: 'req-edit-again', reason: 'first',
      });
      writePage(tempDir, readPage(tempDir, 'decision.md')!);
      const before = sha256Hex(fs.readFileSync(wikiPath('decision.md')));

      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-again', requestId: 'req-undo-again', reason: 'undo the edit',
      })).toThrow(/decision\.md changed since req-edit-again; undo refused/);

      expect(sha256Hex(fs.readFileSync(wikiPath('decision.md')))).toBe(before);
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Use 45 seconds.');
    });

    it('undoes an edit after a withdraw that was undone, and a repeated undo returns the same receipt', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 45 seconds.', expectedRevision: 1, requestId: 'req-edit-w', reason: 'first',
      });
      runWikiLifecycle(tempDir, {
        action: 'withdraw', page: 'decision.md', expectedRevision: 2, requestId: 'req-withdraw-w', reason: 'gone',
      });
      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-withdraw-w', requestId: 'req-undo-withdraw', reason: 'not gone' });
      const undo = { action: 'undo' as const, target: 'req-edit-w', requestId: 'req-undo-edit-w', reason: 'wrong first edit' };

      const receipt = runWikiLifecycle(tempDir, undo);
      expect(readPage(tempDir, 'decision.md')?.frontmatter.lifecycle).toBeUndefined();
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Use 30 seconds.');
      expect(runWikiLifecycle(tempDir, undo)).toEqual(receipt);
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Use 30 seconds.');
    });

    it('undoes two replacements under one title made on different days, and a repeated undo returns the same receipt', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'correct', page: 'decision.md', title: 'Cache Policy', content: 'Use 60 seconds.', decidedAt: '2026-01-11',
        expectedRevision: 1, requestId: 'req-replace-day1', reason: 'first policy',
      });
      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-replace-day1', requestId: 'req-undo-day1', reason: 'not yet' });
      runWikiLifecycle(tempDir, {
        action: 'correct', page: 'decision.md', title: 'Cache Policy', content: 'Use 60 seconds.', decidedAt: '2026-01-12',
        expectedRevision: 3, requestId: 'req-replace-day2', reason: 'second policy',
      });
      const undo = { action: 'undo' as const, target: 'req-replace-day2', requestId: 'req-undo-day2', reason: 'undo the second' };

      const receipt = runWikiLifecycle(tempDir, undo);
      expect(listPages(tempDir)).toEqual(['decision.md']);
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Use 30 seconds.');
      expect(runWikiLifecycle(tempDir, undo)).toEqual(receipt);
      expect(listPages(tempDir)).toEqual(['decision.md']);
    });

    it('repeats a request id with the same receipt and adds no version', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      const input = {
        action: 'edit' as const,
        page: 'decision.md',
        content: 'Use 60 seconds.',
        expectedRevision: 1,
        requestId: 'req-edit-repeat',
        reason: 'typo in the TTL',
      };

      const first = runWikiLifecycle(tempDir, input);
      const again = runWikiLifecycle(tempDir, input);

      expect(again).toEqual(first);
      expect(readPage(tempDir, 'decision.md')?.frontmatter.revision).toBe(2);
    });

    it('under OMC_MEMORY=1 an edit drops the recall approval, and undo writes it back with the replaced text', () => {
      // The memory location refuses a home directory as a project, so the test home is a subdirectory of the temp directory.
      // afterEach restores HOME and USERPROFILE.
      const home = path.join(tempDir, 'home');
      fs.mkdirSync(home);
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      const previousMemory = process.env.OMC_MEMORY;
      process.env.OMC_MEMORY = '1';
      try {
        // Seeded under the switch too: without it the page goes to the home's .omc, not to the temp directory's .omc that the memory location reads.
        seed('decision.md', 'Cache TTL', 'Use 30 seconds.', { recall: true, recall_summary: 'Use 30 seconds.' });
        runWikiLifecycle(tempDir, {
          action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 1, requestId: 'req-edit-recall', reason: 'typo in the TTL',
        });
        const edited = readPage(tempDir, 'decision.md');
        expect(edited?.content).toContain('Use 60 seconds.');
        expect(edited?.frontmatter.recall).toBeUndefined();
        expect(edited?.frontmatter.recall_summary).toBeUndefined();

        runWikiLifecycle(tempDir, {
          action: 'undo', target: 'req-edit-recall', requestId: 'req-undo-recall', reason: 'wrong edit',
        });
        expect(readPage(tempDir, 'decision.md')?.frontmatter).toMatchObject({ recall: true, recall_summary: 'Use 30 seconds.' });
      } finally {
        if (previousMemory === undefined) delete process.env.OMC_MEMORY;
        else process.env.OMC_MEMORY = previousMemory;
      }
    });

    it('an edit that gives only content keeps every other field, and undo restores the page as it was', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.', {
        category: 'decision',
        aliases: ['TTL'],
        about: ['cache'],
        evidence: 'ticket 12',
        sources: [`claude-note:notes/ttl.md#sha256:${'a'.repeat(64)}`],
      });
      const before = readPage(tempDir, 'decision.md')?.frontmatter;

      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 1, requestId: 'req-edit-keep', reason: 'typo',
      });
      const edited = readPage(tempDir, 'decision.md');
      expect(edited?.content).toContain('Use 60 seconds.');
      expect(edited?.frontmatter).toMatchObject({
        title: 'Cache TTL',
        tags: ['memory'],
        category: 'decision',
        aliases: ['TTL'],
        about: ['cache'],
        evidence: 'ticket 12',
        sources: before?.sources,
        created: T0,
      });

      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-edit-keep', requestId: 'req-undo-keep', reason: 'wrong edit' });
      const restored = readPage(tempDir, 'decision.md');
      expect(restored?.content).toContain('Use 30 seconds.');
      expect(restored?.frontmatter).toMatchObject({
        tags: ['memory'],
        category: 'decision',
        aliases: ['TTL'],
        about: ['cache'],
        evidence: 'ticket 12',
        sources: before?.sources,
      });
    });

    it('an edit given tags, category, aliases, about, sources and confidence writes them', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.', { category: 'decision', aliases: ['TTL'], about: ['cache'] });

      runWikiLifecycle(tempDir, {
        action: 'edit',
        page: 'decision.md',
        content: 'Use 60 seconds.',
        tags: ['ops'],
        category: 'reference',
        aliases: [],
        about: ['redis'],
        sources: ['claude-note:notes/redis.md#sha256:' + 'b'.repeat(64)],
        confidence: 'high',
        expectedRevision: 1,
        requestId: 'req-edit-fields',
        reason: 'new facts',
      });

      expect(readPage(tempDir, 'decision.md')?.frontmatter).toMatchObject({
        tags: ['ops'],
        category: 'reference',
        about: ['redis'],
        sources: ['claude-note:notes/redis.md#sha256:' + 'b'.repeat(64)],
        confidence: 'high',
      });
      expect(readPage(tempDir, 'decision.md')?.frontmatter.aliases).toBeUndefined();
    });

    it('an edit given sources keeps the note source the page holds, and a repeat of it returns the same receipt', () => {
      const note = `claude-note:notes/ttl.md#sha256:${'a'.repeat(64)}`;
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.', { sources: [note] });
      const input = {
        action: 'edit' as const,
        page: 'decision.md',
        content: 'Use 60 seconds.',
        sources: ['session-2'],
        expectedRevision: 1,
        requestId: 'req-edit-sources-note',
        reason: 'new source',
      };

      const receipt = runWikiLifecycle(tempDir, input);
      expect(readPage(tempDir, 'decision.md')?.frontmatter.sources).toEqual(['session-2', note]);
      expect(runWikiLifecycle(tempDir, input)).toEqual(receipt);
    });

    it('a repeated undo whose write was interrupted writes the page again instead of reporting success', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 1, requestId: 'req-edit-a', reason: 'first',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 90 seconds.', expectedRevision: 2, requestId: 'req-edit-b', reason: 'second',
      });
      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-edit-b', requestId: 'req-undo-b', reason: 'undo second' });

      // The undo of the first edit wrote its history row, then stopped before it wrote the page.
      const current = fs.readFileSync(wikiPath('decision.md'));
      appendSnapshotUnsafe(path.join(tempDir, '.omc', 'wiki'), 'decision.md', {
        revision: readPage(tempDir, 'decision.md')?.frontmatter.revision ?? 1,
        recordedAt: T0,
        supersededAt: T0,
        op: 'undo',
        requestId: 'req-undo-a',
        bytes: current,
      });

      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-edit-a', requestId: 'req-undo-a', reason: 'undo first' });
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Use 30 seconds.');
    });

    it('an edit that gives only content keeps a scalar about and aliases and links blocks this version cannot read', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      const file = wikiPath('decision.md');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8')
        .replace('links: []', 'links:\n  - name: Ref')
        .replace('\n---\n', '\nabout: src/cache.ts\naliases:\n  - name: TTL\n---\n'));

      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 1, requestId: 'req-edit-raw', reason: 'typo',
      });

      const text = fs.readFileSync(file, 'utf-8');
      expect(text).toContain('Use 60 seconds.');
      expect(text).toContain('about: src/cache.ts');
      expect(text).toContain('  - name: TTL');
      expect(text).toContain('  - name: Ref');
    });

    it('an edit that sets about drops the raw about it replaces and keeps the raw lines another field holds', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      const file = wikiPath('decision.md');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8')
        .replace('\n---\n', '\nabout:\n  - name: Alias\ncustom:\n  - name: Alias\n---\n'));

      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', about: ['cache'], expectedRevision: 1, requestId: 'req-edit-raw-about', reason: 'typo',
      });

      const text = fs.readFileSync(file, 'utf-8');
      expect(readPage(tempDir, 'decision.md')?.frontmatter.about).toEqual(['cache']);
      expect(text).toContain('custom:\n  - name: Alias');
      expect(text.split('\n').filter(line => line === '  - name: Alias')).toHaveLength(1);
    });

    it('refuses a repeated undo once a hand edit has changed the page after its interruption, and changes nothing', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 1, requestId: 'req-edit-a', reason: 'first',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 90 seconds.', expectedRevision: 2, requestId: 'req-edit-b', reason: 'second',
      });
      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-edit-b', requestId: 'req-undo-b', reason: 'undo second' });
      // The undo of the first edit wrote its history row, then stopped before it wrote the page. A hand edit came after that.
      appendSnapshotUnsafe(path.join(tempDir, '.omc', 'wiki'), 'decision.md', {
        revision: readPage(tempDir, 'decision.md')?.frontmatter.revision ?? 1,
        recordedAt: T0,
        supersededAt: T0,
        op: 'undo',
        requestId: 'req-undo-a',
        bytes: fs.readFileSync(wikiPath('decision.md')),
      });
      fs.appendFileSync(wikiPath('decision.md'), '\nAdded by hand.\n');
      const before = sha256Hex(fs.readFileSync(wikiPath('decision.md')));

      expect(() => runWikiLifecycle(tempDir, { action: 'undo', target: 'req-edit-a', requestId: 'req-undo-a', reason: 'undo first' }))
        .toThrow(/decision\.md changed since req-edit-a; undo refused/);
      expect(sha256Hex(fs.readFileSync(wikiPath('decision.md')))).toBe(before);
      expect(JSON.parse(fs.readFileSync(wikiPath('.receipts/req-edit-a.json'), 'utf-8')).undoneBy).toBeUndefined();
    });

    it('refuses to undo the first of two edits when a hand edit came between them and the second edit was undone', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 45 seconds.', expectedRevision: 1, requestId: 'req-edit-one', reason: 'first',
      });
      fs.appendFileSync(wikiPath('decision.md'), '\nAdded by hand.\n');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 2, requestId: 'req-edit-two', reason: 'second',
      });
      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-edit-two', requestId: 'req-undo-two', reason: 'undo second' });
      const before = sha256Hex(fs.readFileSync(wikiPath('decision.md')));

      expect(() => runWikiLifecycle(tempDir, { action: 'undo', target: 'req-edit-one', requestId: 'req-undo-one', reason: 'undo first' }))
        .toThrow(/decision\.md changed since req-edit-one; undo refused/);
      expect(sha256Hex(fs.readFileSync(wikiPath('decision.md')))).toBe(before);
      expect(readPage(tempDir, 'decision.md')?.content).toContain('Added by hand.');
    });

    it('a write that replaces a version records it at the event time it is given, so a read as of a later day finds the new text', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'edit',
        page: 'decision.md',
        content: 'Use 60 seconds.',
        expectedRevision: 1,
        requestId: 'req-edit-at',
        reason: 'imported decision',
        at: '2026-03-01T10:00:00Z',
      });

      const read = readPastPage(tempDir, 'decision.md', { knownAsOf: '2026-03-02T00:00:00Z' });
      expect(read?.verdict).toBe('value');
      expect(read?.page?.content).toContain('Use 60 seconds.');
    });

    it('records an operation at the event time it is given', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      const receipt = runWikiLifecycle(tempDir, {
        action: 'withdraw',
        page: 'decision.md',
        expectedRevision: 1,
        requestId: 'req-withdraw-at',
        reason: 'replayed',
        at: '2026-03-01T10:00:00Z',
      });

      expect(receipt.recordedAt).toBe('2026-03-01T10:00:00.000Z');
      expect(readPage(tempDir, 'decision.md')?.frontmatter.lifecycle_at).toBe('2026-03-01T10:00:00.000Z');
    });

    it('refuses an event time that is not a time', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      expect(() => runWikiLifecycle(tempDir, {
        action: 'withdraw', page: 'decision.md', expectedRevision: 1, requestId: 'req-withdraw-bad-at', reason: 'r', at: 'yesterday',
      })).toThrow(/at: use an ISO 8601 time/);
    });

    it('under OMC_MEMORY=1 a merge keeps the pages an earlier merge of the survivor took in', () => {
      // The memory location refuses a home directory as a project, so the test home is a subdirectory of the temp directory.
      // afterEach restores HOME and USERPROFILE.
      const home = path.join(tempDir, 'home');
      fs.mkdirSync(home);
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      const previousMemory = process.env.OMC_MEMORY;
      process.env.OMC_MEMORY = '1';
      try {
        seed('a.md', 'Alpha', 'One.');
        seed('b.md', 'Beta', 'Two.');
        seed('c.md', 'Gamma', 'Three.');
        runWikiLifecycle(tempDir, { action: 'merge', page: 'b.md', other: 'a.md', requestId: 'req-merge-ab', reason: 'duplicate' });
        runWikiLifecycle(tempDir, { action: 'merge', page: 'c.md', other: 'b.md', requestId: 'req-merge-bc', reason: 'duplicate' });

        expect(readPage(tempDir, 'c.md')?.frontmatter.merged_from).toEqual(['a.md', 'b.md']);
      } finally {
        if (previousMemory === undefined) delete process.env.OMC_MEMORY;
        else process.env.OMC_MEMORY = previousMemory;
      }
    });

    it('without OMC_MEMORY a merge writes only the name of the merged page', () => {
      const previousMemory = process.env.OMC_MEMORY;
      delete process.env.OMC_MEMORY;
      try {
        seed('a.md', 'Alpha', 'One.');
        seed('b.md', 'Beta', 'Two.');
        seed('c.md', 'Gamma', 'Three.');
        runWikiLifecycle(tempDir, { action: 'merge', page: 'b.md', other: 'a.md', requestId: 'req-merge-ab', reason: 'duplicate' });
        runWikiLifecycle(tempDir, { action: 'merge', page: 'c.md', other: 'b.md', requestId: 'req-merge-bc', reason: 'duplicate' });

        expect(readPage(tempDir, 'c.md')?.frontmatter.merged_from).toEqual(['b.md']);
      } finally {
        if (previousMemory === undefined) delete process.env.OMC_MEMORY;
        else process.env.OMC_MEMORY = previousMemory;
      }
    });

    it('refuses to edit a withdrawn page', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.');
      runWikiLifecycle(tempDir, {
        action: 'withdraw',
        page: 'decision.md',
        expectedRevision: 1,
        requestId: 'req-withdraw-before-edit',
        reason: 'no longer true',
      });

      expect(() => runWikiLifecycle(tempDir, {
        action: 'edit',
        page: 'decision.md',
        content: 'Use 60 seconds.',
        expectedRevision: 2,
        requestId: 'req-edit-withdrawn',
        reason: 'typo in the TTL',
      })).toThrow(/not active/);
      expect(readPage(tempDir, 'decision.md')?.frontmatter.revision).toBe(2);
    });
  });

  describe('moved note source', () => {
    it('a correct writes the note a page was moved from as a source, and a repeat with the same request id returns the same receipt', () => {
      seed('auth.md', 'Auth', 'old text');
      const input = {
        action: 'correct' as const,
        page: 'auth.md',
        title: 'Auth v2',
        content: 'new text',
        movedFromNote: 'note:1',
        expectedRevision: 1,
        requestId: 'req-correct-moved',
        reason: 'moved from the project notes',
      };

      const receipt = runWikiLifecycle(tempDir, input);
      expect(readPage(tempDir, 'auth-v2.md')?.frontmatter.sources).toEqual(['moved-note:note:1']);
      expect(runWikiLifecycle(tempDir, input)).toEqual(receipt);
      expect(() => runWikiLifecycle(tempDir, { ...input, movedFromNote: 'note:2' }))
        .toThrow(/requestId req-correct-moved was already used for a different request/);
    });

    it('an edit keeps the note a page was moved from, and undo brings back the note an edit cleared', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.', { sources: ['moved-note:note:1'] });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', sources: ['session-2'], expectedRevision: 1, requestId: 'req-edit-moved-keep', reason: 'new source',
      });
      expect(readPage(tempDir, 'decision.md')?.frontmatter.sources).toEqual(['session-2', 'moved-note:note:1']);

      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 90 seconds.', movedFromNote: null, expectedRevision: 2, requestId: 'req-edit-moved-clear', reason: 'not moved',
      });
      expect(readPage(tempDir, 'decision.md')?.frontmatter.sources).toEqual(['session-2']);

      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-edit-moved-clear', requestId: 'req-undo-moved-clear', reason: 'undo the clear' });
      expect(readPage(tempDir, 'decision.md')?.frontmatter.sources).toEqual(['session-2', 'moved-note:note:1']);
    });

    it('an edit that names another note replaces the one the page was moved from and keeps its other sources', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.', { sources: ['session-1', 'moved-note:note:1'] });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', movedFromNote: 'note:2', expectedRevision: 1, requestId: 'req-edit-moved-other', reason: 'moved again',
      });
      expect(readPage(tempDir, 'decision.md')?.frontmatter.sources).toEqual(['session-1', 'moved-note:note:2']);
    });

    it('an edit of a page without the field changes none of its sources', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.', { sources: ['session-1'] });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 1, requestId: 'req-edit-no-moved', reason: 'typo',
      });
      const page = readPage(tempDir, 'decision.md');
      expect(page?.frontmatter.sources).toEqual(['session-1']);
      expect(fs.readFileSync(wikiPath('decision.md'), 'utf-8')).not.toContain('moved-note:');
    });

    it('keeps a moved-note source this version cannot read, and refuses an id that would not read back', () => {
      seed('decision.md', 'Cache TTL', 'Use 30 seconds.', { sources: ['moved-note:note 1'] });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 60 seconds.', expectedRevision: 1, requestId: 'req-edit-broken-moved', reason: 'typo',
      });
      expect(readPage(tempDir, 'decision.md')?.frontmatter.sources).toEqual(['moved-note:note 1']);

      expect(() => runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 90 seconds.', movedFromNote: 'note 2', expectedRevision: 2, requestId: 'req-edit-space', reason: 'r',
      })).toThrow(/movedFromNote: use 1 to 128 characters/);
      expect(() => runWikiLifecycle(tempDir, {
        action: 'edit', page: 'decision.md', content: 'Use 90 seconds.', sources: ['moved-note:note:3'], expectedRevision: 2, requestId: 'req-edit-given', reason: 'r',
      })).toThrow(/is given as movedFromNote/);
      expect(readPage(tempDir, 'decision.md')?.frontmatter.revision).toBe(2);
    });
  });

  describe('restate', () => {
    it('takes a page through active, superseded by x, superseded by y and active again, with both targets right after each step', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('x.md', 'Ex', 'Two.');
      seed('y.md', 'Why', 'Three.');
      const restate = (requestId: string, expectedRevision: number, state: PageState) => runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state, expectedRevision, requestId, reason: 'from the bundle',
      });

      restate('req-restate-x', 1, { kind: 'superseded', by: 'x.md' });
      expect(readPage(tempDir, 'a.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'x.md' });
      expect(readPage(tempDir, 'x.md')?.frontmatter.supersedes).toEqual(['a.md']);
      expect(readPage(tempDir, 'y.md')?.frontmatter.supersedes).toBeUndefined();

      restate('req-restate-y', 2, { kind: 'superseded', by: 'y.md' });
      expect(readPage(tempDir, 'a.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'y.md' });
      expect(readPage(tempDir, 'x.md')?.frontmatter.supersedes).toBeUndefined();
      expect(readPage(tempDir, 'y.md')?.frontmatter.supersedes).toEqual(['a.md']);

      restate('req-restate-active', 3, { kind: 'active' });
      expect(readPage(tempDir, 'a.md')?.frontmatter.lifecycle).toBeUndefined();
      expect(readPage(tempDir, 'a.md')?.frontmatter.superseded_by).toBeUndefined();
      expect(readPage(tempDir, 'y.md')?.frontmatter.supersedes).toBeUndefined();
    });

    it('sets a page to supersede a target that is itself superseded', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('x.md', 'Ex', 'Two.');
      seed('z.md', 'Zed', 'Three.');
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'x.md', state: { kind: 'superseded', by: 'z.md' }, expectedRevision: 1, requestId: 'req-restate-x-z', reason: 'replaced',
      });

      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-a-x', reason: 'from the bundle',
      });

      expect(readPage(tempDir, 'a.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'x.md' });
      expect(readPage(tempDir, 'x.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'z.md', supersedes: ['a.md'] });
    });

    it('undoes one of two supersedes by the same page after the text of that page and of the replaced page changed', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('b.md', 'Beta', 'Two.');
      seed('x.md', 'Ex', 'Three.');
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-a', reason: 'replaced',
      });
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'b.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-b', reason: 'replaced',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'x.md', content: 'Three, changed.', expectedRevision: 3, requestId: 'req-edit-x', reason: 'fix the text',
      });
      // An edit refuses a replaced page, so its text changes by a plain write, as an import's update does.
      const alpha = readPage(tempDir, 'a.md')!;
      writePageUnsafe(tempDir, { ...alpha, content: '\n# Alpha\n\nOne, changed by hand.\n' });

      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-restate-a', requestId: 'req-undo-a', reason: 'a was replaced by mistake' });

      expect(readPage(tempDir, 'a.md')?.frontmatter.lifecycle).toBeUndefined();
      expect(readPage(tempDir, 'a.md')?.content).toContain('One, changed by hand.');
      expect(readPage(tempDir, 'x.md')?.frontmatter.supersedes).toEqual(['b.md']);
      expect(readPage(tempDir, 'x.md')?.content).toContain('Three, changed.');
      expect(readPage(tempDir, 'b.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'x.md' });
    });

    it('refuses to undo a restate when someone else changed the state of the page since, and changes nothing', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('x.md', 'Ex', 'Two.');
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-refused', reason: 'replaced',
      });
      const page = readPage(tempDir, 'a.md')!;
      writePageUnsafe(tempDir, {
        ...page,
        frontmatter: { ...page.frontmatter, lifecycle: 'withdrawn', superseded_by: undefined, lifecycle_reason: 'withdrawn by hand' },
      }, { op: 'withdraw', requestId: 'req-hand-withdraw' });
      const before = sha256Hex(fs.readFileSync(wikiPath('a.md')));

      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-restate-refused', requestId: 'req-undo-refused', reason: 'no',
      })).toThrow(/a\.md changed since req-restate-refused; undo refused/);
      expect(sha256Hex(fs.readFileSync(wikiPath('a.md')))).toBe(before);
      expect(JSON.parse(fs.readFileSync(wikiPath('.receipts/req-restate-refused.json'), 'utf-8')).undoneBy).toBeUndefined();
    });

    it('undoes a restate, then the edit of the page it superseded, and the edit keeps the text before it', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('x.md', 'Ex', 'Two.');
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'x.md', content: 'Two, edited.', expectedRevision: 1, requestId: 'req-edit-x-target', reason: 'fix the text',
      });
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-a-target', reason: 'replaced',
      });

      runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-restate-a-target', requestId: 'req-undo-restate-a', reason: 'a was replaced by mistake',
      });
      expect(readPage(tempDir, 'a.md')?.frontmatter.lifecycle).toBeUndefined();
      expect(readPage(tempDir, 'x.md')?.frontmatter.supersedes).toBeUndefined();

      runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-x-target', requestId: 'req-undo-edit-x', reason: 'the edit was wrong',
      });
      expect(readPage(tempDir, 'x.md')?.content).toContain('Two.');
      expect(readPage(tempDir, 'x.md')?.content).not.toContain('Two, edited.');
    });

    it('finishes an undo of a restate that an interruption stopped after it wrote the page, with a new request id', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('x.md', 'Ex', 'Two.');
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-cut', reason: 'replaced',
      });
      // The interrupted undo wrote the page back, and stopped before the back link and the receipt.
      const page = readPage(tempDir, 'a.md')!;
      writePageUnsafe(tempDir, {
        ...page,
        frontmatter: { ...page.frontmatter, lifecycle: undefined, superseded_by: undefined, lifecycle_reason: undefined },
      }, { op: 'undo', requestId: 'req-undo-cut' });

      runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-restate-cut', requestId: 'req-undo-retry', reason: 'a was replaced by mistake',
      });
      expect(readPage(tempDir, 'a.md')?.frontmatter.lifecycle).toBeUndefined();
      expect(readPage(tempDir, 'x.md')?.frontmatter.supersedes).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(wikiPath('.receipts/req-restate-cut.json'), 'utf-8')).undoneBy).toBe('req-undo-retry');
    });

    it('undoes an edit after an undo of a restate that moved a name in the supersedes list of the edited page', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('b.md', 'Beta', 'Two.');
      seed('x.md', 'Ex', 'Three.');
      seed('y.md', 'Why', 'Four.');
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-order-a', reason: 'replaced',
      });
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'b.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-order-b', reason: 'replaced',
      });
      runWikiLifecycle(tempDir, {
        action: 'edit', page: 'x.md', content: 'Three, edited.', expectedRevision: 3, requestId: 'req-edit-x-order', reason: 'fix the text',
      });
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'y.md' }, expectedRevision: 2, requestId: 'req-restate-order-moved', reason: 'replaced again',
      });
      // Undo of the move adds a back to x after b, so the names of x are in another order than the edit left them.
      runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-restate-order-moved', requestId: 'req-undo-order-moved', reason: 'a was superseded by x',
      });
      expect(readPage(tempDir, 'x.md')?.frontmatter.supersedes).toEqual(['b.md', 'a.md']);

      runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-edit-x-order', requestId: 'req-undo-edit-x-order', reason: 'the edit was wrong',
      });
      expect(readPage(tempDir, 'x.md')?.content).toContain('Three.');
      expect(readPage(tempDir, 'x.md')?.content).not.toContain('Three, edited.');
    });

    it('refuses to undo a restate that a later restate of the same page has replaced, and changes nothing', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('x.md', 'Ex', 'Two.');
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-stale-1', reason: 'replaced',
      });
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'active' }, expectedRevision: 2, requestId: 'req-restate-stale-2', reason: 'restored',
      });
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 3, requestId: 'req-restate-stale-3', reason: 'replaced again',
      });
      const before = sha256Hex(fs.readFileSync(wikiPath('a.md')));

      expect(() => runWikiLifecycle(tempDir, {
        action: 'undo', target: 'req-restate-stale-1', requestId: 'req-undo-stale-1', reason: 'stale',
      })).toThrow(/a\.md was restated by req-restate-stale-2 after req-restate-stale-1; undo refused/);
      expect(sha256Hex(fs.readFileSync(wikiPath('a.md')))).toBe(before);
      expect(JSON.parse(fs.readFileSync(wikiPath('.receipts/req-restate-stale-1.json'), 'utf-8')).undoneBy).toBeUndefined();
    });

    it('undoes a restate whose earlier state named a page that is gone, and brings the page back active with no replacement named', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('x.md', 'Ex', 'Two.');
      seed('y.md', 'Why', 'Three.');
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'x.md' }, expectedRevision: 1, requestId: 'req-restate-gone-x', reason: 'replaced',
      });
      runWikiLifecycle(tempDir, {
        action: 'restate', page: 'a.md', state: { kind: 'superseded', by: 'y.md' }, expectedRevision: 2, requestId: 'req-restate-gone-y', reason: 'replaced again',
      });
      // The page the earlier state named is removed: undoing the last restate must not name it again.
      deletePage(tempDir, 'x.md');

      runWikiLifecycle(tempDir, { action: 'undo', target: 'req-restate-gone-y', requestId: 'req-undo-gone-y', reason: 'y was wrong' });

      expect(readPage(tempDir, 'a.md')?.frontmatter.lifecycle).toBeUndefined();
      expect(readPage(tempDir, 'a.md')?.frontmatter.superseded_by).toBeUndefined();
      expect(readPage(tempDir, 'y.md')?.frontmatter.supersedes).toBeUndefined();
      expect(fs.existsSync(wikiPath('x.md'))).toBe(false);
      expect(JSON.parse(fs.readFileSync(wikiPath('.receipts/req-restate-gone-y.json'), 'utf-8')).undoneBy).toBe('req-undo-gone-y');
    });

    it('finishes a restate that an interruption stopped before its receipt, when the page was edited by hand before the repeat', () => {
      seed('a.md', 'Alpha', 'One.');
      seed('x.md', 'Ex', 'Two.');
      const request = {
        action: 'restate' as const, page: 'a.md', state: { kind: 'superseded' as const, by: 'x.md' }, expectedRevision: 1,
        requestId: 'req-restate-cut-edited', reason: 'replaced',
      };
      // The interrupted run wrote the page for this request, and stopped before it wrote x and before the receipt.
      const page = readPage(tempDir, 'a.md')!;
      writePageUnsafe(tempDir, {
        ...page,
        frontmatter: { ...page.frontmatter, lifecycle: 'superseded', superseded_by: 'x.md', lifecycle_reason: 'replaced' },
      }, { op: 'restate', requestId: request.requestId });
      const edited = readPage(tempDir, 'a.md')!;
      writePageUnsafe(tempDir, { ...edited, content: '\n# Alpha\n\nOne, edited by hand.\n' });

      runWikiLifecycle(tempDir, request);

      expect(readPage(tempDir, 'a.md')?.frontmatter).toMatchObject({ lifecycle: 'superseded', superseded_by: 'x.md' });
      expect(readPage(tempDir, 'x.md')?.frontmatter.supersedes).toEqual(['a.md']);
      expect(fs.existsSync(wikiPath('.receipts/req-restate-cut-edited.json'))).toBe(true);
    });
  });
});
